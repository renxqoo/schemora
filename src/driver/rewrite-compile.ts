import { emitSchemaFragments } from "../compiler/codegen/emit.ts";
import { irToTsType } from "../compiler/codegen/ir-types.ts";
import { emitLocalTypes } from "../compiler/codegen/utils.ts";
import { COMPILE_METHODS, selectedMethods } from "../ir/compile-methods.ts";
import { isSchemaValue } from "../ir/schema-value.ts";
import { toJsonSchema } from "../ir/to-json-schema.ts";
import type { EvaluatedCompileSite } from "./slice-eval.ts";
import { findClassBodyBrace, findFunctionBodyBrace } from "./decl-scan.ts";
import {
  collectIdentifiers,
  findMatchingClose,
  findMatchingTypeArgsClose,
  isIdentStart,
  nonCodeEnd,
  readIdentEnd,
  skipTrivia,
} from "./lexer.ts";
import type { CompileCallSite, ImportCompileBindings } from "./source-scan.ts";
import type { TextEdit } from "./sourcemap.ts";
import {
  formatDiagnostic,
  isTsFilePath,
  type AotDiagnostic,
  type InFileTransformOptions,
} from "./types.ts";

const EXECUTION_MEMBERS = new Set<string>([...COMPILE_METHODS, "compile", "mode", "toJsonSchema"]);

const SRC_INDEX_TS_RE = /[/\\]src[/\\]index\.ts$/;
const DIST_INDEX_JS_RE = /[/\\]dist[/\\]index\.js$/;

const GUARDED_INTRINSICS: readonly string[] = [
  "Array",
  "BigInt",
  "Blob",
  "Boolean",
  "Date",
  "Error",
  "File",
  "Infinity",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "RangeError",
  "RegExp",
  "Set",
  "String",
  "Symbol",
  "TypeError",
  "Uint8Array",
  "undefined",
];

const NON_CALLEE_KEYWORDS = new Set([
  "return",
  "typeof",
  "void",
  "await",
  "yield",
  "new",
  "in",
  "of",
  "case",
  "throw",
  "delete",
  "else",
  "as",
  "satisfies",
  "instanceof",
]);

function isSpaceCode(c: number): boolean {
  return (
    c === 32 ||
    c === 9 ||
    c === 10 ||
    c === 13 ||
    c === 12 ||
    c === 11 ||
    c === 0x2028 ||
    c === 0x2029
  );
}

/**
 * Checks whether a member/call chain rooted at `s` (starting at the `.` right after `s`)
 * accesses an executable method/property (`.is`, `.decode`, `.parse`, `.mode`, `.toJsonSchema`,
 * etc.) or uses dynamic computed property indexing (`s[k]` / `s.int()[k]`).
 */
function chainUsesExecutionMember(expr: string, firstDotPos: number): boolean {
  const len = expr.length;
  let cur = firstDotPos;

  while (cur < len) {
    const p = skipTrivia(expr, cur);
    if (p >= len) break;

    if (expr[p] === "." || (expr[p] === "?" && expr[p + 1] === ".")) {
      const propStart = skipTrivia(expr, expr[p] === "." ? p + 1 : p + 2);
      if (propStart >= len) return true;
      if (expr[propStart] === "[") return true;
      if (!isIdentStart(expr.charCodeAt(propStart))) break;
      const propEnd = readIdentEnd(expr, propStart);
      const memberName = expr.slice(propStart, propEnd);
      if (EXECUTION_MEMBERS.has(memberName)) return true;
      cur = propEnd;
      continue;
    }

    if (expr[p] === "(") {
      const close = findMatchingClose(expr, p, "(", ")");
      if (close === -1) return true;
      cur = close + 1;
      continue;
    }

    if (expr[p] === "<") {
      const close = findMatchingTypeArgsClose(expr, p);
      if (close !== -1) {
        const afterType = skipTrivia(expr, close + 1);
        if (expr[afterType] === "(") {
          cur = afterType;
          continue;
        }
      }
      break;
    }

    if (expr[p] === "[") {
      // Computed property access directly on a schema chain cannot be proven IR-only.
      return true;
    }

    break;
  }

  return false;
}

function findArrowAfterParen(expr: string, afterCloseParen: number): boolean {
  const len = expr.length;
  let p = skipTrivia(expr, afterCloseParen);
  if (p >= len) return false;
  if (expr[p] === "=" && expr[p + 1] === ">") return true;
  if (expr[p] !== ":") return false;

  p++;
  while (p < len) {
    p = skipTrivia(expr, p);
    if (p >= len) return false;
    const ch = expr[p]!;
    if (ch === "=" && expr[p + 1] === ">") return true;
    if (ch === ";" || ch === "," || ch === ")" || ch === "}" || ch === "]") return false;
    if (ch === "=" && expr[p + 1] !== ">") return false;
    if (ch === "(") {
      const close = findMatchingClose(expr, p, "(", ")");
      if (close === -1) return false;
      p = close + 1;
      continue;
    }
    if (ch === "[") {
      const close = findMatchingClose(expr, p, "[", "]");
      if (close === -1) return false;
      p = close + 1;
      continue;
    }
    if (ch === "{") {
      const close = findMatchingClose(expr, p, "{", "}");
      if (close === -1) return false;
      p = close + 1;
      continue;
    }
    if (ch === "<") {
      const close = findMatchingTypeArgsClose(expr, p);
      if (close === -1) return false;
      p = close + 1;
      continue;
    }
    const skip = nonCodeEnd(expr, p);
    if (skip !== p) {
      p = skip;
      continue;
    }
    p++;
  }
  return false;
}

interface CallbackFrame {
  readonly kind: "block" | "concise" | "paren";
  readonly paren: number;
  readonly brace: number;
  readonly bracket: number;
}

/**
 * Scanner-driven rewriter that replaces pure-IR `s.*` / `Ns.s.*` roots inside an
 * `_extractDeps(...)` argument expression with the pure `schemora/internal/schema` alias
 * so bundlers can tree-shake out the Ref interpreter, while preserving executable `s`
 * whenever `s` is used inside callbacks or accesses execution members on a schema chain.
 */
export function rewriteSchemaRootInExpr(
  expr: string,
  bindings: ImportCompileBindings,
  schemaAlias: string,
): { code: string; rewritten: boolean } {
  const original = { code: expr, rewritten: false };
  if (bindings.sNames.size === 0 && bindings.namespaceNames.size === 0) return original;

  const edits: TextEdit[] = [];
  const frames: CallbackFrame[] = [];
  const templateStack: { depth: number; tagged: boolean }[] = [];
  const pendingBlockBodies = new Set<number>();
  const sCallParens = new Set<number>();
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let prevWasMemberDot = false;
  let prevTokenKind: "s-chain" | "other-callee" | "non-callee" = "non-callee";
  let lastMethod = "";

  const len = expr.length;

  const closeConciseFrames = (): void => {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (
        top.kind === "concise" &&
        top.paren === parenDepth &&
        top.brace === braceDepth &&
        top.bracket === bracketDepth
      ) {
        frames.pop();
      } else {
        break;
      }
    }
  };

  for (let i = 0; i < len;) {
    const ch = expr[i]!;
    if (isSpaceCode(ch.charCodeAt(0))) {
      i++;
      continue;
    }

    // Template literal entry: descend into `${ ... }` interpolations instead of skipping whole template.
    // Tagged templates (`tag\`${s.int()}\`` / `tag<T>\`${s.int()}\``) invoke `tag` at runtime, so
    // their interpolations are unsafe for IR-only rewriting just like helper call arguments.
    if (ch === "`") {
      const isTagged: boolean = prevTokenKind !== "non-callee";
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      while (i < len) {
        if (expr[i] === "\\") {
          i += 2;
          continue;
        }
        if (expr[i] === "$" && expr[i + 1] === "{") {
          templateStack.push({ depth: braceDepth, tagged: isTagged });
          if (isTagged) {
            frames.push({
              kind: "block",
              paren: parenDepth,
              brace: braceDepth,
              bracket: bracketDepth,
            });
          }
          braceDepth++;
          i += 2;
          break;
        }
        if (expr[i] === "`") {
          prevTokenKind = isTagged ? "other-callee" : "non-callee";
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    const skip = nonCodeEnd(expr, i);
    if (skip !== i) {
      if (!(ch === "/" && (expr[i + 1] === "/" || expr[i + 1] === "*"))) {
        prevWasMemberDot = false;
        prevTokenKind = "non-callee";
        lastMethod = "";
      }
      i = skip;
      continue;
    }

    // Arrow function `=>`
    if (ch === "=" && expr[i + 1] === ">") {
      const afterArrow = skipTrivia(expr, i + 2);
      if (expr[afterArrow] === "{") {
        pendingBlockBodies.add(afterArrow);
      } else {
        frames.push({
          kind: "concise",
          paren: parenDepth,
          brace: braceDepth,
          bracket: bracketDepth,
        });
      }
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i += 2;
      continue;
    }

    // Preserve callee classification across TS generic call / tagged-template arguments
    // (`fn<T>(...)`, `s.custom<T>(...)`, `tag<T>\`...\``)
    if (ch === "<" && prevTokenKind !== "non-callee") {
      const closeType = findMatchingTypeArgsClose(expr, i);
      if (closeType !== -1) {
        const afterType = skipTrivia(expr, closeType + 1);
        if (expr[afterType] === "(" || expr[afterType] === "`") {
          i = closeType + 1;
          continue;
        }
      }
    }

    if (ch === ",") {
      closeConciseFrames();
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      continue;
    }

    if (ch === "(") {
      const closeParen = findMatchingClose(expr, i, "(", ")");
      if (closeParen !== -1) {
        const methodBody = findFunctionBodyBrace(expr, closeParen + 1);
        if (methodBody !== null) {
          pendingBlockBodies.add(methodBody.open);
          frames.push({
            kind: "paren",
            paren: parenDepth,
            brace: braceDepth,
            bracket: bracketDepth,
          });
        } else if (findArrowAfterParen(expr, closeParen + 1)) {
          frames.push({
            kind: "paren",
            paren: parenDepth,
            brace: braceDepth,
            bracket: bracketDepth,
          });
        } else if (
          prevTokenKind === "s-chain" &&
          lastMethod !== "default" &&
          lastMethod !== "catch"
        ) {
          sCallParens.add(parenDepth);
        } else if (prevTokenKind !== "non-callee") {
          // Calls to user helpers (`makeValidator(s.coerce.int())`), constructors, or
          // `.default(...)`/`.catch(...)` value slots can receive an executable schema at runtime.
          frames.push({
            kind: "paren",
            paren: parenDepth,
            brace: braceDepth,
            bracket: bracketDepth,
          });
        }
      }
      parenDepth++;
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      continue;
    }
    if (ch === ")") {
      closeConciseFrames();
      parenDepth = Math.max(0, parenDepth - 1);
      if (frames.length > 0) {
        const top = frames[frames.length - 1]!;
        if (top.kind === "paren" && top.paren === parenDepth) {
          frames.pop();
        }
      }
      prevWasMemberDot = false;
      prevTokenKind = sCallParens.delete(parenDepth) ? "s-chain" : "other-callee";
      lastMethod = "";
      i++;
      continue;
    }

    if (ch === "[") {
      bracketDepth++;
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      continue;
    }
    if (ch === "]") {
      closeConciseFrames();
      bracketDepth = Math.max(0, bracketDepth - 1);
      prevWasMemberDot = false;
      prevTokenKind = "other-callee";
      lastMethod = "";
      i++;
      continue;
    }

    if (ch === "{") {
      if (pendingBlockBodies.delete(i)) {
        frames.push({
          kind: "block",
          paren: parenDepth,
          brace: braceDepth,
          bracket: bracketDepth,
        });
      }
      braceDepth++;
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      continue;
    }
    if (ch === "}") {
      closeConciseFrames();
      braceDepth = Math.max(0, braceDepth - 1);

      // Resume outer template literal when closing `${ ... }`
      if (
        templateStack.length > 0 &&
        templateStack[templateStack.length - 1]!.depth === braceDepth
      ) {
        const tpl = templateStack.pop()!;
        if (tpl.tagged && frames.length > 0) {
          const top = frames[frames.length - 1]!;
          if (top.kind === "block" && top.brace === braceDepth) {
            frames.pop();
          }
        }
        prevWasMemberDot = false;
        prevTokenKind = "non-callee";
        lastMethod = "";
        i++;
        while (i < len) {
          if (expr[i] === "\\") {
            i += 2;
            continue;
          }
          if (expr[i] === "$" && expr[i + 1] === "{") {
            templateStack.push({ depth: braceDepth, tagged: tpl.tagged });
            if (tpl.tagged) {
              frames.push({
                kind: "block",
                paren: parenDepth,
                brace: braceDepth,
                bracket: bracketDepth,
              });
            }
            braceDepth++;
            i += 2;
            break;
          }
          if (expr[i] === "`") {
            prevTokenKind = tpl.tagged ? "other-callee" : "non-callee";
            i++;
            break;
          }
          i++;
        }
        continue;
      }

      if (frames.length > 0) {
        const top = frames[frames.length - 1]!;
        if (top.kind === "block" && top.brace === braceDepth) {
          frames.pop();
        }
      }
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      continue;
    }

    if (ch === ".") {
      const isSpread = expr[i + 1] === "." && expr[i + 2] === ".";
      prevWasMemberDot = !isSpread;
      if (isSpread) {
        prevTokenKind = "non-callee";
        lastMethod = "";
      }
      i += isSpread ? 3 : 1;
      continue;
    }

    if (ch === "?" && expr[i + 1] === ".") {
      const next2 = expr.charCodeAt(i + 2);
      if (!(next2 >= 48 && next2 <= 57)) {
        prevWasMemberDot = true;
        i += 2;
        continue;
      }
    }

    if (!isIdentStart(ch.charCodeAt(0))) {
      prevWasMemberDot = false;
      prevTokenKind = "non-callee";
      lastMethod = "";
      i++;
      continue;
    }

    const idEnd = readIdentEnd(expr, i);
    const ident = expr.slice(i, idEnd);

    if (!prevWasMemberDot) {
      if (ident === "function" || ident === "class") {
        // Locate body `{` for function/class expression and protect entire body as callback scope
        let scan = idEnd;
        if (ident === "function") {
          scan = skipTrivia(expr, scan);
          if (expr[scan] === "*") scan = skipTrivia(expr, scan + 1);
          if (scan < len && isIdentStart(expr.charCodeAt(scan))) {
            scan = skipTrivia(expr, readIdentEnd(expr, scan));
          }
          if (expr[scan] === "<") {
            const te = findMatchingTypeArgsClose(expr, scan);
            if (te !== -1) scan = skipTrivia(expr, te + 1);
          }
          if (expr[scan] === "(") {
            const cp = findMatchingClose(expr, scan, "(", ")");
            if (cp !== -1) {
              const body = findFunctionBodyBrace(expr, cp + 1);
              if (body !== null) pendingBlockBodies.add(body.open);
            }
          }
        } else {
          const body = findClassBodyBrace(expr, scan);
          if (body !== null) pendingBlockBodies.add(body.open);
        }
        prevWasMemberDot = false;
        prevTokenKind = "non-callee";
        lastMethod = "";
        i = idEnd;
        continue;
      }

      if (bindings.sNames.has(ident)) {
        if (frames.length > 0) return original;
        const afterId = skipTrivia(expr, idEnd);
        if (expr[afterId] !== ".") return original;
        if (chainUsesExecutionMember(expr, afterId)) return original;
        edits.push({ start: i, end: idEnd, code: schemaAlias });
        prevWasMemberDot = false;
        prevTokenKind = "s-chain";
        lastMethod = "";
        i = idEnd;
        continue;
      }

      if (bindings.namespaceNames.has(ident)) {
        if (frames.length > 0) return original;
        const afterNs = skipTrivia(expr, idEnd);
        if (expr[afterNs] !== ".") return original;
        const propStart = skipTrivia(expr, afterNs + 1);
        if (propStart < len && isIdentStart(expr.charCodeAt(propStart))) {
          const propEnd = readIdentEnd(expr, propStart);
          if (expr.slice(propStart, propEnd) === "s") {
            const afterS = skipTrivia(expr, propEnd);
            if (expr[afterS] !== ".") return original;
            if (chainUsesExecutionMember(expr, afterS)) return original;
            edits.push({ start: i, end: propEnd, code: schemaAlias });
            prevWasMemberDot = false;
            prevTokenKind = "s-chain";
            lastMethod = "";
            i = propEnd;
            continue;
          }
        }
      }

      prevTokenKind = NON_CALLEE_KEYWORDS.has(ident) ? "non-callee" : "other-callee";
      lastMethod = ident;
    } else {
      lastMethod = ident;
      if (prevTokenKind !== "s-chain") prevTokenKind = "other-callee";
    }

    prevWasMemberDot = false;
    i = idEnd;
  }

  if (edits.length === 0) return original;

  let code = expr;
  for (let idx = edits.length - 1; idx >= 0; idx--) {
    const edit = edits[idx]!;
    code = code.slice(0, edit.start) + edit.code + code.slice(edit.end);
  }
  return { code, rewritten: true };
}

export function inferPureSchemaImport(opts: InFileTransformOptions): string {
  if (opts.schemaImport !== undefined) return opts.schemaImport;
  if (opts.coreImport !== undefined && SRC_INDEX_TS_RE.test(opts.coreImport)) {
    return opts.coreImport.replace(SRC_INDEX_TS_RE, "/src/schema/index.ts");
  }
  if (opts.coreImport !== undefined && DIST_INDEX_JS_RE.test(opts.coreImport)) {
    return opts.coreImport.replace(DIST_INDEX_JS_RE, "/dist/schema/index.js");
  }
  return "schemora/internal/schema";
}

export function reportDiagnostic(
  diag: AotDiagnostic,
  diagnostics: AotDiagnostic[],
  opts: InFileTransformOptions,
): void {
  diagnostics.push(diag);
  if (opts.onDiagnostic !== undefined) {
    opts.onDiagnostic(diag);
  } else if (diag.level === "warn" || diag.level === "error") {
    console.warn(formatDiagnostic(diag));
  }
}

export interface BuildReplacementsResult {
  readonly replacements: readonly TextEdit[];
  readonly preamble: string;
}

export function buildCompileReplacements(
  source: string,
  filePath: string,
  absFile: string,
  calls: readonly CompileCallSite[],
  evaluatedResults: readonly EvaluatedCompileSite[],
  bindings: ImportCompileBindings,
  diagnostics: AotDiagnostic[],
  opts: InFileTransformOptions,
): BuildReplacementsResult | null {
  const isTs = isTsFilePath(filePath);
  const runtimeImport = opts.runtimeImport ?? "schemora/runtime";
  const pureSchemaImport = inferPureSchemaImport(opts);
  const usedHelpers = new Set<string>();
  let needsPureSchemaImport = false;

  // Only import aliases share the user's scope. Helpers, sentinels and
  // temporaries are local to each initializer, including late imports.
  let prefix = "__schemoraImport";
  while (source.includes(prefix)) prefix += "_";

  // Generated initializers run in the caller's lexical scope. Rebind only
  // intrinsic names that occur in their source, including destructured imports.
  const names = collectIdentifiers(source);
  const intrinsics = GUARDED_INTRINSICS.filter((name) => names.has(name));
  const replacements: TextEdit[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    const evalRes = evaluatedResults[i];
    if (evalRes === undefined || !evalRes.ok || !isSchemaValue(evalRes.value)) {
      const reason =
        evalRes !== undefined && !evalRes.ok
          ? (evalRes.error ?? "dynamic runtime dependency")
          : "expression did not evaluate to a static schemora Schema";
      reportDiagnostic(
        {
          level: opts.strictAot ? "error" : "info",
          file: absFile,
          message: `${opts.strictAot ? "Cannot compile" : "Using Ref for"} '${call.varName}': ${reason}`,
        },
        diagnostics,
        opts,
      );
      if (opts.strictAot) {
        throw new Error(
          `[schemora strictAot] ${absFile}: Failed to AOT-compile '${call.varName}': ${reason}`,
        );
      }
      continue;
    }

    const maybeSchema = evalRes.value;
    let uniqueName = call.varName;
    let suffix = i;
    while (usedNames.has(uniqueName)) {
      uniqueName = `${call.varName}_${suffix++}`;
    }
    usedNames.add(uniqueName);

    const options = evalRes.opts;
    const outTypeExpr = isTs ? irToTsType(maybeSchema.__ir, "out") : "unknown";
    const inTypeExpr = isTs ? irToTsType(maybeSchema.__ir, "in") : "unknown";
    const frag = emitSchemaFragments(maybeSchema, {
      name: uniqueName,
      scopePrefix: `__schemora_${uniqueName}_`,
      runtimeImport,
      targetEngine: opts.targetEngine ?? "auto",
      ...(options?.methods !== undefined ? { methods: [...selectedMethods(options)] } : {}),
      ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
      ...(opts.rejectReDoS !== undefined ? { rejectReDoS: opts.rejectReDoS } : {}),
      tsTypes: isTs,
      outTypeExpr,
      inTypeExpr,
      exportFns: false,
    });

    if (frag.analyzed.warnings.length > 0 && opts.onWarning !== undefined) {
      opts.onWarning(uniqueName, frag.analyzed.warnings);
    }

    const helpers = new Set(frag.usedHelpers);
    if (frag.fnNames.bindDeps !== undefined) usedHelpers.add("extractDeps");
    if (frag.fnNames.decode !== undefined) helpers.add("makeStandard");

    const fields: string[] = [isTs ? 'mode: "aot" as const' : 'mode: "aot"'];
    if (frag.fnNames.is !== undefined) {
      fields.push(
        isTs
          ? `is: ${frag.fnNames.is} as (value: unknown) => value is ${outTypeExpr}`
          : `is: ${frag.fnNames.is}`,
      );
    }
    if (frag.fnNames.decode !== undefined) fields.push(`decode: ${frag.fnNames.decode}`);
    if (frag.fnNames.parse !== undefined) fields.push(`parse: ${frag.fnNames.parse}`);
    if (selectedMethods(options).has("encode")) {
      fields.push(`encode: ${frag.fnNames.encode ?? "undefined"}`);
    }
    if (frag.fnNames.stringify !== undefined) fields.push(`stringify: ${frag.fnNames.stringify}`);
    if (frag.fnNames.validateStringify !== undefined) {
      fields.push(`validateStringify: ${frag.fnNames.validateStringify}`);
    }

    const stdTypeArgs = isTs ? `<${inTypeExpr}, ${outTypeExpr}>` : "";
    if (options?.jsonSchema && frag.fnNames.decode !== undefined) {
      // Pre-compute static JSON Schemas at build time — ZERO runtime toJsonSchema cost!
      const json = (side: "domain" | "wire", target: "draft-2020-12" | "llm-strict") => {
        const data = JSON.stringify(toJsonSchema(maybeSchema, { side, target }));
        // Object literals special-case __proto__, JSON text does not.
        return data.includes('"__proto__":') ? `JSON.parse(${JSON.stringify(data)})` : data;
      };
      helpers.add("jsonTarget");
      const wireDraft = json("wire", "draft-2020-12");
      const wireLlm = json("wire", "llm-strict");
      const domDraft = json("domain", "draft-2020-12");
      const domLlm = json("domain", "llm-strict");
      fields.push(
        `"~standard": { ..._makeStandard${stdTypeArgs}(${frag.fnNames.decode}), jsonSchema: { input: (o${isTs ? ": { readonly target: string }" : ""}) => (_jsonTarget(o.target) === "llm-strict" ? ${wireLlm} : ${wireDraft}), output: (o${isTs ? ": { readonly target: string }" : ""}) => (_jsonTarget(o.target) === "llm-strict" ? ${domLlm} : ${domDraft}) } }`,
      );
    } else if (frag.fnNames.decode !== undefined) {
      fields.push(`"~standard": _makeStandard${stdTypeArgs}(${frag.fnNames.decode})`);
    }
    const valueExpr = `({ ${fields.join(", ")} })`;

    const locals: string[] = [];
    if (isTs) locals.push(emitLocalTypes(runtimeImport));
    if (intrinsics.length > 0) {
      usedHelpers.add("intrinsics");
      locals.push(`const { ${intrinsics.join(", ")} } = ${prefix}_intrinsics;`);
    }
    if (frag.needsFailSentinel) locals.push("const _FAIL=Symbol();");
    for (const h of helpers) {
      usedHelpers.add(h);
      locals.push(`const _${h} = ${prefix}_${h};`);
    }
    locals.push(frag.body);

    let param = "";
    let args = "";
    if (frag.fnNames.bindDeps !== undefined) {
      const rewrittenArg = rewriteSchemaRootInExpr(call.schemaArgText, bindings, `${prefix}_s`);
      if (rewrittenArg.rewritten) needsPureSchemaImport = true;
      param = isTs ? "deps: readonly unknown[]" : "deps";
      args = `${prefix}_extractDeps(${rewrittenArg.code}${rewrittenArg.code.includes("//") ? "\n" : ""})`;
      locals.push(`${frag.fnNames.bindDeps}(deps);`);
    }

    const replacementCode = `((${param})=>{\n${locals.join("\n")}\nreturn ${valueExpr};\n})(${args})`;
    replacements.push({ start: call.start, end: call.end, code: replacementCode });
  }

  if (replacements.length === 0) return null;

  const preambleLines: string[] = [
    "// [schemora in-file AOT transform — zero eval, CSP & Bun AOT safe]",
  ];
  if (usedHelpers.size > 0) {
    const helperSpecs = [...usedHelpers].sort().map((h) => `${h} as ${prefix}_${h}`);
    preambleLines.push(
      `import { ${helperSpecs.join(", ")} } from ${JSON.stringify(runtimeImport)};`,
    );
  }
  if (needsPureSchemaImport) {
    preambleLines.push(`import { s as ${prefix}_s } from ${JSON.stringify(pureSchemaImport)};`);
  }

  return {
    replacements,
    preamble: `\n${preambleLines.join("\n")}\n`,
  };
}
