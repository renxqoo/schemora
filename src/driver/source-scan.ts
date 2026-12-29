import path from "node:path";
import { sanitizeIdent } from "../core/utils.ts";
import {
  findMatchingClose,
  findMatchingTypeArgsClose,
  isAsiBoundary,
  isIdentStart,
  isLineTerminatorCode,
  isWhitespaceCode,
  matchKeywordAt,
  nonCodeEnd,
  readIdentEnd,
  scanStringLiteralEnd,
  scanTypeAnnotationToEq,
  skipTrivia,
  splitTopLevelArgs,
} from "./lexer.ts";

export interface CompileCallSite {
  readonly start: number;
  readonly end: number;
  readonly schemaArgText: string;
  readonly optsArgText?: string;
  readonly moduleScope: boolean;
  readonly varName: string;
}

export interface ImportBinding {
  readonly kind: "default" | "namespace" | "named";
  readonly imported: string;
  readonly local: string;
}

export interface ModuleImport {
  readonly full: string;
  readonly spec: string;
  readonly specStartRel: number;
  readonly specEndRel: number;
  readonly end: number;
  readonly isTypeOnly: boolean;
  readonly bindings: readonly ImportBinding[];
}

export interface ImportCompileBindings {
  readonly sNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
}

const MAY_CONTAIN_COMPILE_RE = /\bcompile\b/;
const COMPOUND_ASSIGN_2 = new Set(["+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="]);
const COMPOUND_ASSIGN_3 = new Set(["**=", "<<=", ">>=", "&&=", "||=", "??="]);

/**
 * Fast pre-filter usable by Bun/Vite/Rollup/esbuild plugins before invoking full transform.
 */
export function mayContainCompileCall(source: string): boolean {
  return MAY_CONTAIN_COMPILE_RE.test(source);
}

function unquoteSpecToken(token: string): string {
  if (token.length >= 2 && (token[0] === "'" || token[0] === '"')) {
    return token.slice(1, -1);
  }
  return token;
}

function parseNamedImportList(
  src: string,
  openBrace: number,
  closeBrace: number,
  isTypeOnly: boolean,
  out: ImportBinding[],
): void {
  if (isTypeOnly) return;
  let p = openBrace + 1;
  while (p < closeBrace) {
    const tokens: string[] = [];
    while (p < closeBrace) {
      p = skipTrivia(src, p);
      if (p >= closeBrace) break;
      const ch = src[p]!;
      if (ch === ",") {
        p++;
        break;
      }
      if (ch === "'" || ch === '"') {
        const end = scanStringLiteralEnd(src, p);
        tokens.push(src.slice(p, Math.min(end, closeBrace)));
        p = end;
        continue;
      }
      if (isIdentStart(src.charCodeAt(p))) {
        const end = Math.min(readIdentEnd(src, p), closeBrace);
        tokens.push(src.slice(p, end));
        p = end;
        continue;
      }
      p++;
    }

    if (tokens.length === 0) continue;
    // Skip inline TypeScript type specifiers: `{ type s }`, `{ type s as z }`, `{ type type as t }`
    if (tokens[0] === "type" && tokens.length >= 2 && tokens[1] !== "as") {
      continue;
    }
    if (tokens.length === 1) {
      const name = unquoteSpecToken(tokens[0]!);
      out.push({ kind: "named", imported: name, local: name });
    } else if (tokens.length >= 3 && tokens[1] === "as") {
      out.push({ kind: "named", imported: unquoteSpecToken(tokens[0]!), local: tokens[2]! });
    }
  }
}

function scanImportStatement(src: string, start: number): ModuleImport | null {
  const len = src.length;
  if (!matchKeywordAt(src, start, "import")) return null;

  let p = skipTrivia(src, start + 6);
  if (p >= len || src[p] === "(" || src[p] === ".") return null;

  const bindings: ImportBinding[] = [];
  let isTypeOnly = false;

  if (src[p] !== "'" && src[p] !== '"') {
    if (matchKeywordAt(src, p, "type")) {
      const afterType = skipTrivia(src, p + 4);
      const nextCh = src[afterType];
      if (
        nextCh === "{" ||
        nextCh === "*" ||
        (afterType < len &&
          isIdentStart(src.charCodeAt(afterType)) &&
          !matchKeywordAt(src, afterType, "from"))
      ) {
        isTypeOnly = true;
        p = afterType;
      }
    }

    if (p < len && isIdentStart(src.charCodeAt(p))) {
      const defEnd = readIdentEnd(src, p);
      if (!isTypeOnly) {
        bindings.push({ kind: "default", imported: "default", local: src.slice(p, defEnd) });
      }
      p = skipTrivia(src, defEnd);
      if (src[p] === ",") p = skipTrivia(src, p + 1);
    }

    if (src[p] === "*") {
      p = skipTrivia(src, p + 1);
      if (!matchKeywordAt(src, p, "as")) return null;
      p = skipTrivia(src, p + 2);
      if (p >= len || !isIdentStart(src.charCodeAt(p))) return null;
      const nsEnd = readIdentEnd(src, p);
      if (!isTypeOnly) {
        bindings.push({ kind: "namespace", imported: "*", local: src.slice(p, nsEnd) });
      }
      p = skipTrivia(src, nsEnd);
    }

    if (src[p] === "{") {
      const closeBrace = findMatchingClose(src, p, "{", "}");
      if (closeBrace === -1) return null;
      parseNamedImportList(src, p, closeBrace, isTypeOnly, bindings);
      p = skipTrivia(src, closeBrace + 1);
    }

    if (!matchKeywordAt(src, p, "from")) return null;
    p = skipTrivia(src, p + 4);
  }

  if (src[p] !== "'" && src[p] !== '"') return null;
  const specStart = p;
  const specEnd = scanStringLiteralEnd(src, specStart);
  if (specEnd <= specStart + 1) return null;
  const spec = src.slice(specStart + 1, specEnd - 1);

  let stmtEnd = specEnd;
  const afterSpec = skipTrivia(src, specEnd);
  if (matchKeywordAt(src, afterSpec, "with") || matchKeywordAt(src, afterSpec, "assert")) {
    const kwLen = src.startsWith("with", afterSpec) ? 4 : 6;
    const afterAttrKw = skipTrivia(src, afterSpec + kwLen);
    if (src[afterAttrKw] === "{") {
      const attrClose = findMatchingClose(src, afterAttrKw, "{", "}");
      if (attrClose !== -1) stmtEnd = attrClose + 1;
    }
  }

  const afterStmt = skipTrivia(src, stmtEnd);
  if (src[afterStmt] === ";") stmtEnd = afterStmt + 1;

  return {
    full: src.slice(start, stmtEnd),
    spec,
    specStartRel: specStart - start,
    specEndRel: specEnd - start,
    end: stmtEnd,
    isTypeOnly,
    bindings,
  };
}

function matchMemberChainEnd(src: string, identEnd: number): number {
  const len = src.length;
  let cur = identEnd;
  let hasMember = false;

  while (cur < len) {
    const p = skipTrivia(src, cur);
    if (src[p] === "." && !(src[p + 1] === "." && src[p + 2] === ".")) {
      const propStart = skipTrivia(src, p + 1);
      if (propStart >= len || !isIdentStart(src.charCodeAt(propStart))) break;
      cur = readIdentEnd(src, propStart);
      hasMember = true;
      continue;
    }
    if (src[p] === "?" && src[p + 1] === ".") {
      const propStart = skipTrivia(src, p + 2);
      if (propStart < len && isIdentStart(src.charCodeAt(propStart))) {
        cur = readIdentEnd(src, propStart);
        hasMember = true;
        continue;
      }
      if (src[propStart] === "[") {
        const closeBracket = findMatchingClose(src, propStart, "[", "]");
        if (closeBracket === -1) break;
        cur = closeBracket + 1;
        hasMember = true;
        continue;
      }
      break;
    }
    if (src[p] === "[") {
      const closeBracket = findMatchingClose(src, p, "[", "]");
      if (closeBracket === -1) break;
      cur = closeBracket + 1;
      hasMember = true;
      continue;
    }
    break;
  }

  return hasMember ? cur : -1;
}

function isMutationOperatorAt(src: string, pos: number): boolean {
  const ch = src[pos];
  if (ch === undefined) return false;
  const next = src[pos + 1];
  if (ch === "=" && next !== "=" && next !== ">") return true;
  if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) return true;
  if (COMPOUND_ASSIGN_2.has(src.slice(pos, pos + 2))) return true;
  if (COMPOUND_ASSIGN_3.has(src.slice(pos, pos + 3))) return true;
  return src.startsWith(">>>=", pos);
}

export function moduleFacts(src: string): {
  imports: ModuleImport[];
  writes: Set<string>;
} {
  const imports: ModuleImport[] = [];
  const writes = new Set<string>();
  const len = src.length;
  let braceDepth = 0;
  let prevWasMemberDot = false;
  const templateBraceDepths: number[] = [];

  const scanTemplateChunk = (startIdx: number): number => {
    let j = startIdx;
    while (j < len) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === "$" && src[j + 1] === "{") {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        return j + 2;
      }
      if (src[j] === "`") {
        return j + 1;
      }
      j++;
    }
    return len;
  };

  for (let i = 0; i < len;) {
    const ch = src[i]!;
    if (isWhitespaceCode(ch.charCodeAt(0))) {
      i++;
      continue;
    }
    // Descend into template `${...}` interpolations so mutations like `\`${(cfg.min = 10)}\``
    // are never missed by top-level write analysis.
    if (ch === "`") {
      prevWasMemberDot = false;
      i = scanTemplateChunk(i + 1);
      continue;
    }
    const end = nonCodeEnd(src, i);
    if (end !== i) {
      if (!(ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
        prevWasMemberDot = false;
      }
      i = end;
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      prevWasMemberDot = false;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      prevWasMemberDot = false;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        i = scanTemplateChunk(i + 1);
        continue;
      }
      i++;
      continue;
    }

    if ((ch === "+" && src[i + 1] === "+") || (ch === "-" && src[i + 1] === "-")) {
      const targetStart = skipTrivia(src, i + 2);
      if (targetStart < len && isIdentStart(src.charCodeAt(targetStart))) {
        const targetEnd = readIdentEnd(src, targetStart);
        if (matchMemberChainEnd(src, targetEnd) !== -1) {
          writes.add(src.slice(targetStart, targetEnd));
        }
      }
      prevWasMemberDot = false;
      i += 2;
      continue;
    }

    if (ch === ".") {
      const isSpread = src[i + 1] === "." && src[i + 2] === ".";
      prevWasMemberDot = !isSpread;
      i += isSpread ? 3 : 1;
      continue;
    }

    if (!isIdentStart(ch.charCodeAt(0))) {
      prevWasMemberDot = false;
      i++;
      continue;
    }

    if (!prevWasMemberDot) {
      if (braceDepth === 0 && matchKeywordAt(src, i, "import")) {
        const parsed = scanImportStatement(src, i);
        if (parsed !== null) {
          imports.push(parsed);
          prevWasMemberDot = false;
          i = parsed.end;
          continue;
        }
      }

      if (matchKeywordAt(src, i, "delete")) {
        const targetStart = skipTrivia(src, i + 6);
        if (targetStart < len && isIdentStart(src.charCodeAt(targetStart))) {
          const targetEnd = readIdentEnd(src, targetStart);
          if (matchMemberChainEnd(src, targetEnd) !== -1) {
            writes.add(src.slice(targetStart, targetEnd));
          }
        }
        prevWasMemberDot = false;
        i += 6;
        continue;
      }

      const idEnd = readIdentEnd(src, i);
      const memberEnd = matchMemberChainEnd(src, idEnd);
      if (memberEnd !== -1 && isMutationOperatorAt(src, skipTrivia(src, memberEnd))) {
        writes.add(src.slice(i, idEnd));
      }
      prevWasMemberDot = false;
      i = idEnd;
      continue;
    }

    prevWasMemberDot = false;
    i = readIdentEnd(src, i);
  }

  return { imports, writes };
}

export function detectCompileBindings(
  imports: readonly ModuleImport[],
  sourceDir: string,
  coreImport?: string,
): ImportCompileBindings {
  const sNames = new Set<string>();
  const namespaceNames = new Set<string>();
  const resolvedCore =
    coreImport !== undefined && (coreImport.startsWith(".") || path.isAbsolute(coreImport))
      ? path.resolve(coreImport)
      : undefined;

  for (const imp of imports) {
    if (imp.isTypeOnly || imp.bindings.length === 0) continue;
    const isSchemoraImport =
      imp.spec === coreImport ||
      imp.spec === "schemora" ||
      imp.spec === "schemora/internal/schema" ||
      (resolvedCore !== undefined &&
        (imp.spec.startsWith(".") || path.isAbsolute(imp.spec)) &&
        path.resolve(sourceDir, imp.spec) === resolvedCore);
    if (!isSchemoraImport) continue;

    for (const binding of imp.bindings) {
      if (binding.kind === "namespace") namespaceNames.add(binding.local);
      else if (binding.kind === "named" && binding.imported === "s") sNames.add(binding.local);
    }
  }

  return { sNames, namespaceNames };
}

function scanCalleeAfterBinding(src: string, identEnd: number, isNamespace: boolean): number {
  let p = skipTrivia(src, identEnd);
  if (isNamespace) {
    if (src[p] !== ".") return -1;
    p = skipTrivia(src, p + 1);
    if (!matchKeywordAt(src, p, "s")) return -1;
    p = skipTrivia(src, p + 1);
  }
  if (src[p] !== ".") return -1;
  p = skipTrivia(src, p + 1);
  if (!matchKeywordAt(src, p, "compile")) return -1;
  return p + 7;
}

function scanDeclaratorInit(
  src: string,
  start: number,
): { name: string | null; initOffset: number } | null {
  const len = src.length;
  const p = skipTrivia(src, start);
  if (p >= len) return null;

  let name: string | null = null;
  let afterPattern: number;
  if (isIdentStart(src.charCodeAt(p))) {
    afterPattern = readIdentEnd(src, p);
    name = src.slice(p, afterPattern);
  } else if (src[p] === "{") {
    const close = findMatchingClose(src, p, "{", "}");
    if (close === -1) return null;
    afterPattern = close + 1;
  } else if (src[p] === "[") {
    const close = findMatchingClose(src, p, "[", "]");
    if (close === -1) return null;
    afterPattern = close + 1;
  } else {
    return null;
  }

  const afterWs = skipTrivia(src, afterPattern);
  let eqIdx = -1;
  if (src[afterWs] === ":") {
    eqIdx = scanTypeAnnotationToEq(src, afterWs);
  } else if (src[afterWs] === "=" && src[afterWs + 1] !== "=" && src[afterWs + 1] !== ">") {
    eqIdx = afterWs;
  }
  if (eqIdx === -1) return null;
  return { name, initOffset: skipTrivia(src, eqIdx + 1) };
}

/**
 * Finds all Schemora `s.compile(...)` / `Ns.s.compile(...)` call sites in `src`,
 * skipping comments, strings, templates, regexes, and member accesses such as `obj.\n s.compile`.
 */
export function findCompileCalls(src: string, bindings: ImportCompileBindings): CompileCallSite[] {
  if (bindings.sNames.size === 0 && bindings.namespaceNames.size === 0) return [];

  const sites: CompileCallSite[] = [];
  const len = src.length;
  let anonSeq = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prevWasMemberDot = false;
  let lastSigChar = "";

  let pendingDeclName: string | null = null;
  let pendingInitOffset = -1;
  let pendingExportDefaultOffset = -1;
  let activeVarDeclBraceDepth = -1;

  for (let i = 0; i < len;) {
    const ch = src[i]!;
    const code = ch.charCodeAt(0);
    if (isWhitespaceCode(code)) {
      if (
        isLineTerminatorCode(code) &&
        !(code === 13 && src[i + 1] === "\n") &&
        activeVarDeclBraceDepth === braceDepth &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        isAsiBoundary(src, i, lastSigChar)
      ) {
        activeVarDeclBraceDepth = -1;
      }
      i++;
      continue;
    }

    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      if (!(ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
        prevWasMemberDot = false;
        lastSigChar = ch;
      }
      i = skip;
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (activeVarDeclBraceDepth > braceDepth) activeVarDeclBraceDepth = -1;
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === ";") {
      if (activeVarDeclBraceDepth === braceDepth && parenDepth === 0 && bracketDepth === 0) {
        activeVarDeclBraceDepth = -1;
      }
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === ",") {
      if (activeVarDeclBraceDepth === braceDepth && parenDepth === 0 && bracketDepth === 0) {
        const nextDecl = scanDeclaratorInit(src, i + 1);
        if (nextDecl !== null) {
          pendingDeclName = nextDecl.name;
          pendingInitOffset = nextDecl.initOffset;
        }
      }
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }
    if (ch === ".") {
      const isSpread = src[i + 1] === "." && src[i + 2] === ".";
      prevWasMemberDot = !isSpread;
      lastSigChar = ch;
      i += isSpread ? 3 : 1;
      continue;
    }

    if (!isIdentStart(ch.charCodeAt(0))) {
      prevWasMemberDot = false;
      lastSigChar = ch;
      i++;
      continue;
    }

    const idEnd = readIdentEnd(src, i);
    const ident = src.slice(i, idEnd);

    if (!prevWasMemberDot) {
      if (
        (ident === "const" || ident === "let" || ident === "var") &&
        parenDepth === 0 &&
        bracketDepth === 0
      ) {
        const afterKw = skipTrivia(src, idEnd);
        if (!(ident === "const" && matchKeywordAt(src, afterKw, "enum"))) {
          activeVarDeclBraceDepth = braceDepth;
          const decl = scanDeclaratorInit(src, afterKw);
          if (decl !== null) {
            pendingDeclName = decl.name;
            pendingInitOffset = decl.initOffset;
          }
        }
        prevWasMemberDot = false;
        lastSigChar = "I";
        i = idEnd;
        continue;
      }

      if (ident === "export" && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        const afterExport = skipTrivia(src, idEnd);
        if (matchKeywordAt(src, afterExport, "default")) {
          pendingExportDefaultOffset = skipTrivia(src, afterExport + 7);
        }
        prevWasMemberDot = false;
        lastSigChar = "I";
        i = idEnd;
        continue;
      }

      const ns = bindings.namespaceNames.has(ident);
      if (ns || bindings.sNames.has(ident)) {
        const afterCallee = scanCalleeAfterBinding(src, idEnd, ns);
        if (afterCallee !== -1) {
          let openParen = skipTrivia(src, afterCallee);
          if (src[openParen] === "<") {
            const typeEnd = findMatchingTypeArgsClose(src, openParen);
            if (typeEnd !== -1) openParen = skipTrivia(src, typeEnd + 1);
          }
          if (src[openParen] === "(") {
            const closeParen = findMatchingClose(src, openParen, "(", ")");
            if (closeParen !== -1) {
              const rawArgBody = src.slice(openParen + 1, closeParen).trim();
              if (rawArgBody.length > 0) {
                const splitArgs = splitTopLevelArgs(rawArgBody);
                const schemaArgText = splitArgs[0];
                if (schemaArgText !== undefined && schemaArgText.length > 0) {
                  const optsArgText = splitArgs[1];
                  const isPendingInit = i === pendingInitOffset;
                  const isPendingDefault = i === pendingExportDefaultOffset;
                  const varName =
                    isPendingInit && pendingDeclName !== null
                      ? pendingDeclName
                      : `Schema${anonSeq++}`;

                  sites.push({
                    start: i,
                    end: closeParen + 1,
                    moduleScope:
                      braceDepth === 0 &&
                      parenDepth === 0 &&
                      bracketDepth === 0 &&
                      (isPendingInit || isPendingDefault),
                    schemaArgText,
                    ...(optsArgText !== undefined ? { optsArgText } : {}),
                    varName: sanitizeIdent(varName),
                  });
                  prevWasMemberDot = false;
                  lastSigChar = ")";
                  i = closeParen + 1;
                  continue;
                }
              }
            }
          }
        }
      }
    }

    prevWasMemberDot = false;
    lastSigChar = "I";
    i = idEnd;
  }

  return sites;
}

/**
 * Pure static main-thread precheck: determines whether `source` actually imports
 * Schemora and contains at least one candidate `compile(...)` call without touching
 * the filesystem or spawning a worker thread.
 */
export function hasCandidateCompileCall(
  source: string,
  sourceDir = "",
  coreImport?: string,
): boolean {
  if (!mayContainCompileCall(source)) return false;
  const { imports } = moduleFacts(source);
  const bindings = detectCompileBindings(imports, sourceDir, coreImport);
  if (bindings.sNames.size === 0 && bindings.namespaceNames.size === 0) return false;
  return findCompileCalls(source, bindings).length > 0;
}
