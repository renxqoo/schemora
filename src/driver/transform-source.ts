import {
  COMPILE_METHODS,
  selectedMethods,
  type CompileSchemaOptions,
} from "../ir/compile-methods.ts";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { emitSchemaFragments } from "../compiler/codegen/emit.ts";
import { emitLocalTypes, sanitizeIdent } from "../compiler/codegen/utils.ts";
import { toJsonSchema } from "../json-schema/to-json-schema.ts";
import { type IRNode } from "../ir/nodes.ts";
import { isSchemaValue } from "../ir/schema-value.ts";
import { hasPropertyDefault } from "../ir/walk.ts";
import { loadFreshSchemaModule, type AotCompileOptions, type AotDiagnostic } from "./shared.ts";
import { generateSourceMap, type SourceMapV3, type TextEdit } from "./sourcemap.ts";

export type InFileTransformOptions = AotCompileOptions;

export interface InFileTransformResult {
  readonly code: string;
  readonly map: SourceMapV3;
  readonly compiledCount: number;
  readonly watchedFiles: readonly string[];
  readonly diagnostics: readonly AotDiagnostic[];
}

interface CompileCallSite {
  readonly start: number;
  readonly end: number;
  readonly schemaArgText: string;
  readonly optsArgText?: string;
  readonly moduleScope: boolean;
  readonly varName: string;
}

interface ImportCompileBindings {
  readonly sNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentChar(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

const REGEX_PRECEDING_CHARS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "+",
  "-",
  "*",
  "%",
  "~",
  "<",
  ">",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "in",
  "of",
  "yield",
  "await",
  "new",
  "void",
  "delete",
]);

function canStartRegexLiteral(src: string, slashIdx: number): boolean {
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(src[j]!)) j--;
  if (j < 0) return true;
  const prev = src[j]!;
  if (REGEX_PRECEDING_CHARS.has(prev)) return true;
  if (isIdentChar(prev.charCodeAt(0))) {
    let start = j;
    while (start > 0 && isIdentChar(src.charCodeAt(start - 1))) start--;
    return REGEX_PRECEDING_KEYWORDS.has(src.slice(start, j + 1));
  }
  return false;
}

function scanRegexLiteralEnd(src: string, slashIdx: number): number {
  const len = src.length;
  if (src[slashIdx] !== "/" || src[slashIdx + 1] === "/" || src[slashIdx + 1] === "*") return -1;
  if (!canStartRegexLiteral(src, slashIdx)) return -1;
  let i = slashIdx + 1;
  let inClass = false;
  while (i < len) {
    const ch = src[i]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      i++;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i++;
      continue;
    }
    if (ch === "/") {
      let end = i;
      while (end + 1 < len && /[a-zA-Z]/.test(src[end + 1]!)) end++;
      return end;
    }
    i++;
  }
  return -1;
}

function findMatchingClose(src: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  const len = src.length;
  for (let i = openIdx; i < len; i++) {
    const ch = src[i]!;
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits top-level comma-separated call arguments safely (respecting nesting, strings, regexes, comments). */
function splitTopLevelArgs(argBody: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  const len = argBody.length;
  for (let i = 0; i < len; i++) {
    const ch = argBody[i]!;
    const skip = nonCodeEnd(argBody, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const seg = argBody.slice(start, i).trim();
      if (seg.length > 0) args.push(seg);
      start = i + 1;
    }
  }
  const tail = argBody.slice(start).trim();
  if (tail.length > 0) args.push(tail);
  return args;
}

/**
 * Fast pre-filter usable by Bun/Vite/Rollup/esbuild plugins before invoking full transform.
 */
export function mayContainCompileCall(source: string): boolean {
  return /\bcompile\b/.test(source);
}

function nonCodeEnd(src: string, start: number): number {
  const len = src.length;
  let i = start;
  const ch = src[i]!;
  const next = src[i + 1];

  if (ch === "/" && next === "/") {
    i += 2;
    while (i < len && src[i] !== "\n") i++;
    return i + 1;
  }
  if (ch === "/" && next === "*") {
    i += 2;
    while (i < len && !(src[i] === "*" && src[i + 1] === "/")) i++;
    i++;
    return i + 1;
  }
  if (ch === "/") {
    const reEnd = scanRegexLiteralEnd(src, i);
    if (reEnd !== -1) {
      i = reEnd;
      return i + 1;
    }
  }
  if (ch === "'" || ch === '"') {
    const q = ch;
    i++;
    while (i < len) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === q) break;
      i++;
    }
    return i + 1;
  }
  if (ch === "`") {
    i++;
    while (i < len) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === "$" && src[i + 1] === "{") {
        const closeBrace = findMatchingClose(src, i + 1, "{", "}");
        if (closeBrace === -1) return len;
        i = closeBrace + 1;
        continue;
      }
      if (src[i] === "`") break;
      i++;
    }
    return i + 1;
  }

  return start;
}

interface ModuleImport {
  full: string;
  clause: string;
  spec: string;
  end: number;
}
function moduleFacts(src: string) {
  const imports: ModuleImport[] = [];
  const writes = new Set<string>();
  const memberWrite =
    /([\w$]+)(?:\s*(?:\.\s*[\w$]+|\[[^\]\n]+\]))+\s*(?:[+*/%&|^-]?=(?!=|>)|\+\+|--)/y;
  const from =
    /(?<![.\w$])import\s*(?:type\s+)?((?:[\w$]+\s*,?\s*)?(?:\{[^{};]*\}|\*\s*as\s+[\w$]+)?)\s*from\s*["']([^"']+)["']\s*;?/y;
  for (let i = 0; i < src.length;) {
    const end = nonCodeEnd(src, i);
    if (end !== i) {
      i = end;
      continue;
    }
    if (!isIdentStart(src.charCodeAt(i))) {
      i++;
      continue;
    }
    if (src.startsWith("import", i)) {
      from.lastIndex = i;
      const m = from.exec(src);
      if (m) {
        imports.push({ full: m[0], clause: m[1]!, spec: m[2]!, end: from.lastIndex });
        i = from.lastIndex;
        continue;
      }
    }
    memberWrite.lastIndex = i;
    const write = memberWrite.exec(src);
    if (write) writes.add(write[1]!);
    while (i < src.length && isIdentChar(src.charCodeAt(i))) i++;
  }
  return { imports, writes };
}
function skipTrivia(src: string, i: number) {
  const trivia = /(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*)+/y;
  trivia.lastIndex = i;
  return trivia.test(src) ? trivia.lastIndex : i;
}
function detectCompileBindings(
  imports: ModuleImport[],
  sourceDir: string,
  coreImport?: string,
): ImportCompileBindings {
  const sNames = new Set<string>();
  const namespaceNames = new Set<string>();
  const resolvedCore =
    coreImport !== undefined && (coreImport.startsWith(".") || path.isAbsolute(coreImport))
      ? path.resolve(coreImport)
      : undefined;

  for (const { full, clause, spec } of imports) {
    if (/^\s*import\s+type\s+/.test(full)) continue;
    const isSchemoraImport =
      spec === coreImport ||
      spec === "schemora" ||
      spec === "schemora/internal/schema" ||
      (resolvedCore !== undefined &&
        (spec.startsWith(".") || path.isAbsolute(spec)) &&
        path.resolve(sourceDir, spec) === resolvedCore);
    if (!isSchemoraImport) continue;

    const nsMatch = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause);
    if (nsMatch?.[1] !== undefined) namespaceNames.add(nsMatch[1]);

    const namedMatch = /\{([^}]*)\}/.exec(clause);
    if (namedMatch?.[1] !== undefined) {
      for (const part of namedMatch[1].split(",")) {
        const cleaned = part.replace(/^\s*type\s+/, "").trim();
        if (cleaned.length === 0) continue;
        const asParts = cleaned.split(/\s+as\s+/);
        const imported = asParts[0]!.trim();
        const local = (asParts[1] ?? imported).trim();
        if (imported === "s") sNames.add(local);
      }
    }
  }

  return { sNames, namespaceNames };
}

/**
 * Find Schemora calls, skipping comments, strings, templates and regexes.
 */
function findCompileCalls(src: string, bindings: ImportCompileBindings): CompileCallSite[] {
  const sites: CompileCallSite[] = [];
  const len = src.length;
  let anonSeq = 0;
  let braceDepth = 0;

  for (let i = 0; i < len; i++) {
    const ch = src[i]!;
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    if (ch === "{") braceDepth++;
    if (ch === "}") braceDepth--;
    if (isIdentStart(ch.charCodeAt(0))) {
      const prevCode = i > 0 ? src.charCodeAt(i - 1) : 0;
      if (i > 0 && (isIdentChar(prevCode) || src[i - 1] === ".")) continue;

      let idEnd = i + 1;
      while (idEnd < len && isIdentChar(src.charCodeAt(idEnd))) idEnd++;
      const ident = src.slice(i, idEnd);

      const ns = bindings.namespaceNames.has(ident);
      if (!ns && !bindings.sNames.has(ident)) {
        i = idEnd - 1;
        continue;
      }
      const rest = src.slice(idEnd);
      const match = ns ? /^\s*\.\s*s\s*\.\s*compile\b/.exec(rest) : /^\s*\.\s*compile\b/.exec(rest);
      if (!match) {
        i = idEnd - 1;
        continue;
      }
      const afterCallee = idEnd + match[0].length;
      let openParen = skipTrivia(src, afterCallee);
      if (src[openParen] === "<") {
        const end = findMatchingClose(src, openParen, "<", ">");
        if (end !== -1) openParen = skipTrivia(src, end + 1);
      }
      if (src[openParen] !== "(") {
        i = afterCallee - 1;
        continue;
      }

      const closeParen = findMatchingClose(src, openParen, "(", ")");
      if (closeParen === -1) continue;

      const rawArgBody = src.slice(openParen + 1, closeParen).trim();
      if (rawArgBody.length === 0) continue;

      const splitArgs = splitTopLevelArgs(rawArgBody);
      const schemaArgText = splitArgs[0];
      if (schemaArgText === undefined || schemaArgText.length === 0) continue;
      const optsArgText = splitArgs[1];

      const before = src.slice(Math.max(0, i - 160), i);
      const declMatch = /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*$/.exec(
        before,
      );
      const varName = declMatch?.[1] ?? `Schema${anonSeq++}`;

      sites.push({
        start: i,
        end: closeParen + 1,
        moduleScope:
          braceDepth === 0 && (declMatch !== null || /export\s+default\s*$/.test(before)),
        schemaArgText,
        ...(optsArgText !== undefined ? { optsArgText } : {}),
        varName: sanitizeIdent(varName),
      });
      i = closeParen;
    }
  }
  return sites;
}

// ============================================================================
// tsconfig.json `paths` & `baseUrl` Resolver
// ============================================================================

interface PathRule {
  readonly prefix: string;
  // An absent suffix denotes an exact key, an empty suffix a trailing "*".
  readonly suffix?: string;
  readonly targets: readonly string[];
}
interface TsConfigPaths {
  readonly baseDir: string;
  readonly paths: readonly PathRule[];
}

function stripJsonComments(text: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += next!;
        i++;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

async function loadTsConfigPaths(
  startDir: string,
  watched: Set<string>,
): Promise<TsConfigPaths | null> {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    const candidate = path.join(cur, "tsconfig.json");
    try {
      const raw = await fs.readFile(candidate, "utf8");
      watched.add(candidate);
      const parsed = JSON.parse(stripJsonComments(raw)) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      const co = parsed.compilerOptions;
      if (co?.paths === undefined) {
        return null;
      }
      const baseDir = co.baseUrl !== undefined ? path.resolve(cur, co.baseUrl) : cur;
      const entries: PathRule[] = [];
      for (const [pattern, targets] of Object.entries(co.paths)) {
        const star = pattern.indexOf("*");
        if (star === -1) {
          entries.push({ prefix: pattern, targets });
        } else {
          entries.push({
            prefix: pattern.slice(0, star),
            suffix: pattern.slice(star + 1),
            targets,
          });
        }
      }
      // Exact matches precede patterns. Ties keep the config's declaration order.
      entries.sort(
        (a, b) =>
          Number(a.suffix !== undefined) - Number(b.suffix !== undefined) ||
          b.prefix.length - a.prefix.length,
      );
      return { baseDir, paths: entries };
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

const RESOLVE_EXTS = ["", ".ts", ".mts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"];

async function resolveExistingFile(basePath: string): Promise<string | null> {
  for (const ext of RESOLVE_EXTS) {
    const p = `${basePath}${ext}`;
    try {
      const st = await fs.stat(p);
      if (st.isFile()) return p;
    } catch {
      // continue
    }
  }
  return null;
}

async function resolveSpecifier(
  spec: string,
  sourceDir: string,
  tsPaths: TsConfigPaths | null,
  watched: Set<string>,
): Promise<string> {
  if (spec.startsWith(".") || path.isAbsolute(spec)) {
    const raw = path.resolve(sourceDir, spec);
    const existing = (await resolveExistingFile(raw)) ?? raw;
    watched.add(existing);
    return existing;
  }
  if (tsPaths !== null) {
    const rule = tsPaths.paths.find(({ prefix, suffix }) =>
      suffix === undefined
        ? spec === prefix
        : spec.length >= prefix.length + suffix.length &&
          spec.startsWith(prefix) &&
          spec.endsWith(suffix),
    );
    if (rule) {
      const match = spec.slice(rule.prefix.length, spec.length - (rule.suffix?.length ?? 0));
      for (const target of rule.targets) {
        const candidate = path.resolve(
          tsPaths.baseDir,
          target.replace("*", () => match),
        );
        const existing = await resolveExistingFile(candidate);
        if (existing !== null) {
          watched.add(existing);
          return existing;
        }
      }
    }
  }
  try {
    return import.meta.resolve(spec);
  } catch {
    return spec;
  }
}

interface TopDecl {
  readonly names: readonly string[];
  readonly code: string;
  readonly isImport: boolean;
  readonly importedFrom?: string;
}

function collectIdentifiers(expr: string): Set<string> {
  const ids = new Set<string>();
  const re = /\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr)) !== null) {
    ids.add(m[1]!);
  }
  return ids;
}

function parseImportBindings(stmt: string): string[] {
  const bindings: string[] = [];
  const named = /\{([^}]*)\}/.exec(stmt);
  if (named?.[1] !== undefined) {
    for (const part of named[1].split(",")) {
      const cleaned = part.replace(/^\s*type\s+/, "").trim();
      if (cleaned.length === 0) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const local = (asParts[1] ?? asParts[0]!).trim();
      if (local.length > 0) bindings.push(local);
    }
  }
  const ns = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(stmt);
  if (ns?.[1] !== undefined) bindings.push(ns[1]);
  const def = /^import\s+(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,|from\b)/.exec(stmt.trim());
  if (def?.[1] !== undefined) bindings.push(def[1]);
  return bindings;
}

function extractPatternBindingNames(pattern: string): string[] {
  const trimmed = pattern.trim();
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) return [trimmed];
  const names: string[] = [];
  // Handle object destructuring `{ a, b: c = 1, ...rest }` and array destructuring `[x, y]`
  const cleaned = trimmed.replace(/=\s*[^,}\]]+/g, "");
  const parts = cleaned.replace(/^[{[]|[}\]]$/g, "").split(",");
  for (const part of parts) {
    const p = part
      .trim()
      .replace(/^\.\.\./, "")
      .trim();
    if (p.length === 0) continue;
    const colon = p.lastIndexOf(":");
    const target = colon !== -1 ? p.slice(colon + 1).trim() : p;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(target)) names.push(target);
  }
  return names;
}

const NEW_STMT_RE =
  /^[ \t]*(?:export\b|const\b|let\b|var\b|function\b|class\b|enum\b|type\b|interface\b|import\b|if\b|for\b|while\b|return\b|switch\b|try\b)/;

function isAsiBoundary(src: string, newlineIdx: number): boolean {
  let k = newlineIdx - 1;
  while (k >= 0 && (src[k] === " " || src[k] === "\t" || src[k] === "\r")) k--;
  if (k >= 0) {
    const prev = src[k]!;
    if (
      prev === "=" ||
      prev === "," ||
      prev === "." ||
      prev === "?" ||
      prev === ":" ||
      prev === "+" ||
      prev === "-" ||
      prev === "*" ||
      prev === "&" ||
      prev === "|"
    ) {
      return false;
    }
  }
  let nextStart = newlineIdx + 1;
  while (nextStart < src.length && (src[nextStart] === "\n" || src[nextStart] === "\r")) {
    nextStart++;
  }
  if (nextStart >= src.length) return true;
  const rest = src.slice(nextStart);
  if (/^[ \t]*(?:\.|[?][.]|\?|:|&&|\|\||\?\?)/.test(rest)) return false;
  return NEW_STMT_RE.test(rest);
}

async function extractTopLevelDecls(
  src: string,
  importMatches: ModuleImport[],
  writes: Set<string>,
  sourceDir: string,
  tsPaths: TsConfigPaths | null,
  watched: Set<string>,
): Promise<{ decls: Map<string, TopDecl>; importEndOffset: number }> {
  const decls = new Map<string, TopDecl>();
  let importEndOffset = 0;

  for (const m of importMatches) {
    importEndOffset = Math.max(importEndOffset, m.end);
    if (/^\s*import\s+type\s+/.test(m.full)) continue;
    const rewrittenSpec = await resolveSpecifier(m.spec, sourceDir, tsPaths, watched);
    const start = m.full.lastIndexOf(m.spec) - 1;
    const rewrittenCode =
      m.full.slice(0, start) +
      JSON.stringify(rewrittenSpec) +
      m.full.slice(start + m.spec.length + 2);
    const bindings = parseImportBindings(m.full);
    const decl: TopDecl = {
      names: bindings,
      code: rewrittenCode,
      isImport: true,
      importedFrom: rewrittenSpec,
    };
    for (const b of bindings) decls.set(b, decl);
  }

  const lines = src;
  let depth = 0;
  let i = 0;
  const len = lines.length;
  while (i < len) {
    const ch = lines[i]!;
    const skip = nonCodeEnd(lines, i);
    if (skip !== i) {
      i = skip;
      continue;
    }
    if (depth === 0 && (i === 0 || lines[i - 1] === "\n" || lines[i - 1] === ";")) {
      const slice = lines.slice(i);
      const varMatch =
        /^[ \t]*(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*|\{[^}]+\}|\[[^\]]+\])\s*(?::[^=]+)?=/.exec(
          slice,
        );
      if (varMatch !== null) {
        const names = extractPatternBindingNames(varMatch[1]!);
        let j = i + varMatch[0].length;
        let bDepth = 0;
        while (j < len) {
          const c = lines[j]!;
          const end = nonCodeEnd(lines, j);
          if (end !== j) {
            j = end;
            continue;
          }
          if (c === "(" || c === "{" || c === "[") bDepth++;
          else if (c === ")" || c === "}" || c === "]") bDepth--;
          else if (c === ";" && bDepth === 0) {
            j++;
            break;
          } else if (c === "\n" && bDepth === 0 && isAsiBoundary(lines, j)) {
            j++;
            break;
          }
          j++;
        }
        const stmt = lines.slice(i, j).replace(/^\s*export\s+/, "");
        if (!mayContainCompileCall(stmt) && !names.some((n) => writes.has(n))) {
          const decl: TopDecl = { names, code: stmt, isImport: false };
          for (const n of names) decls.set(n, decl);
        }
        i = j;
        continue;
      }

      const blockDeclMatch =
        /^[ \t]*(?:export\s+)?(?:const\s+enum|enum|class|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
          slice,
        );
      if (blockDeclMatch !== null) {
        const name = blockDeclMatch[1]!;
        const braceIdx = lines.indexOf("{", i);
        if (braceIdx !== -1) {
          const closeBrace = findMatchingClose(lines, braceIdx, "{", "}");
          if (closeBrace !== -1) {
            const stmt = lines.slice(i, closeBrace + 1).replace(/^\s*export\s+/, "");
            const decl: TopDecl = { names: [name], code: stmt, isImport: false };
            decls.set(name, decl);
            i = closeBrace + 1;
            continue;
          }
        }
      }
    }

    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    i++;
  }

  return { decls, importEndOffset };
}

// Only rewrite simple builder calls. Inside callbacks a schema may need
// executable methods or a name may refer to a shadowing parameter.
const EXECUTION_MEMBERS = new Set<string>([...COMPILE_METHODS, "compile", "mode", "toJsonSchema"]);

function rewriteSchemaRootInExpr(
  expr: string,
  sNames: ReadonlySet<string>,
  schemaAlias: string,
): { code: string; rewritten: boolean } {
  const original = { code: expr, rewritten: false };
  // Leave computed access, comments, regexes and templates to the JS engine.
  if (
    expr.includes("/") ||
    expr.includes("`") ||
    expr.includes("[") ||
    /\b(?:function|class)\b|\)\s*(?::[^{]+)?\{/.test(expr)
  )
    return original;
  const callback = expr.indexOf("=>");
  const tokens = /'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|[A-Za-z_$][\w$]*/g;
  let used = false;
  let needsExecution = false;
  const code = expr.replace(tokens, (name: string, index: number) => {
    if (EXECUTION_MEMBERS.has(name)) needsExecution = true;
    if (!sNames.has(name) || expr[index - 1] === "." || expr[index + name.length] !== ".")
      return name;
    if (callback !== -1 && index > callback) needsExecution = true;
    used = true;
    return schemaAlias;
  });
  return needsExecution || !used ? original : { code, rewritten: true };
}

function inferPureSchemaImport(opts: InFileTransformOptions): string {
  if (opts.schemaImport !== undefined) return opts.schemaImport;
  if (opts.coreImport !== undefined && /[/\\]src[/\\]index\.ts$/.test(opts.coreImport)) {
    return opts.coreImport.replace(/[/\\]src[/\\]index\.ts$/, "/src/schema/index.ts");
  }
  if (opts.coreImport !== undefined && /[/\\]dist[/\\]index\.js$/.test(opts.coreImport)) {
    return opts.coreImport.replace(/[/\\]dist[/\\]index\.js$/, "/dist/schema/index.js");
  }
  return "schemora/internal/schema";
}

function literalToTs(value: string | number | boolean | bigint): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number" && !Number.isFinite(value)) return "number";
  return JSON.stringify(value);
}

function isFiniteKeyNode(node: IRNode, side: "in" | "out", seen = new Set<IRNode>()): boolean {
  switch (node.kind) {
    case "literal":
    case "enum":
      return true;
    case "optional":
    case "readonly":
    case "refine":
    case "default":
      return isFiniteKeyNode(node.inner, side, seen);
    case "union":
    case "xor":
      return node.options.length > 0 && node.options.every((o) => isFiniteKeyNode(o, side, seen));
    case "codec":
      return isFiniteKeyNode(side === "in" ? node.wire : node.domain, side, seen);
    case "transform":
      return isFiniteKeyNode(side === "in" ? node.inner : node.output, side, seen);
    case "lazy": {
      if (seen.has(node)) return false;
      const next = new Set(seen);
      next.add(node);
      return isFiniteKeyNode(node.getter().__ir, side, next);
    }
    default:
      return false;
  }
}

function isRecordKeySafe(node: IRNode, side: "in" | "out", seen = new Set<IRNode>()): boolean {
  switch (node.kind) {
    case "string":
    case "number":
    case "symbol":
    case "never":
      return true;
    case "literal":
      return typeof node.value === "string" || typeof node.value === "number";
    case "enum":
      return true;
    case "optional":
    case "readonly":
    case "refine":
      return isRecordKeySafe(node.inner, side, seen);
    case "union":
    case "xor":
      return node.options.every((o) => isRecordKeySafe(o, side, seen));
    case "codec":
      if (side === "in" && node.builtin === "jsonString") return true;
      return isRecordKeySafe(side === "in" ? node.wire : node.domain, side, seen);
    case "transform":
      return isRecordKeySafe(side === "in" ? node.inner : node.output, side, seen);
    case "lazy": {
      if (seen.has(node)) return false;
      const next = new Set(seen);
      next.add(node);
      return isRecordKeySafe(node.getter().__ir, side, next);
    }
    default:
      return false;
  }
}

function irToTsType(node: IRNode, side: "in" | "out", seen = new Set<IRNode>()): string {
  switch (node.kind) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "bigint":
      return "bigint";
    case "date":
      return "Date";
    case "blob":
      return node.file ? "File" : "Blob";
    case "uint8array":
      return "Uint8Array";
    case "symbol":
      return "symbol";
    case "null":
      return "null";
    case "undefined":
      return "undefined";
    case "unknown":
    case "instanceof":
    case "custom":
      return "unknown";
    case "conditional":
      if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
        return `(${irToTsType(node.thenBranch, side, seen)} | ${irToTsType(node.elseBranch, side, seen)})`;
      }
      return "unknown";
    case "never":
      return "never";
    case "literal":
      return literalToTs(node.value);
    case "enum":
      return node.values.length === 0 ? "never" : `(${node.values.map(literalToTs).join(" | ")})`;
    case "optional":
    case "refine":
      return irToTsType(node.inner, side, seen);
    case "nullable":
      return `(${irToTsType(node.inner, side, seen)} | null)`;
    case "undefinable":
      return `(${irToTsType(node.inner, side, seen)} | undefined)`;
    case "default":
      return side === "in"
        ? `(${irToTsType(node.inner, side, seen)} | undefined)`
        : irToTsType(node.inner, side, seen);
    case "catch":
      return side === "in" ? "unknown" : irToTsType(node.inner, side, seen);
    case "readonly":
      return side === "out"
        ? `Readonly<${irToTsType(node.inner, side, seen)}>`
        : irToTsType(node.inner, side, seen);
    case "object": {
      const members = node.props.map((p) => {
        const hasDef = hasPropertyDefault(p.schema);
        const opt = side === "in" ? p.optional || hasDef : p.optional && !hasDef;
        return `${JSON.stringify(p.key)}${opt ? "?" : ""}: ${irToTsType(p.schema, side, seen)}`;
      });
      return `{ ${members.join("; ")} }`;
    }
    case "array":
      return `(${irToTsType(node.item, side, seen)})[]`;
    case "tuple": {
      const items = node.items.map((it) => irToTsType(it, side, seen));
      if (node.rest !== undefined) items.push(`...(${irToTsType(node.rest, side, seen)})[]`);
      return `[${items.join(", ")}]`;
    }
    case "record": {
      const safeKey = isRecordKeySafe(node.key, side, seen);
      const k = safeKey ? irToTsType(node.key, side, seen) : "string";
      const v = irToTsType(node.value, side, seen);
      return safeKey && isFiniteKeyNode(node.key, side, seen)
        ? `Partial<Record<${k}, ${v}>>`
        : `Record<${k}, ${v}>`;
    }
    case "map":
      return `Map<${irToTsType(node.key, side, seen)}, ${irToTsType(node.value, side, seen)}>`;
    case "set":
      return `Set<${irToTsType(node.item, side, seen)}>`;
    case "union":
    case "xor":
      return node.options.length === 0
        ? "never"
        : `(${node.options.map((o) => irToTsType(o, side, seen)).join(" | ")})`;
    case "intersection":
      return `(${irToTsType(node.left, side, seen)} & ${irToTsType(node.right, side, seen)})`;
    case "codec":
      if (side === "in" && node.builtin !== undefined) {
        switch (node.builtin) {
          case "jsonString":
            return "string";
          case "stringBool":
            return "(string | boolean)";
          case "coerceInt":
          case "coerceNumber":
            return "(number | string)";
          case "coerceBigInt":
            return "(bigint | number | string)";
          case "coerceBoolean":
            return "(boolean | string | number)";
          case "coerceDate":
            return "(Date | string | number)";
          case "coerceString":
            return "(string | number | boolean | bigint)";
        }
      }
      return side === "in"
        ? irToTsType(node.wire, "in", seen)
        : irToTsType(node.domain, "out", seen);
    case "transform":
      return side === "in"
        ? irToTsType(node.inner, "in", seen)
        : irToTsType(node.output, "out", seen);
    case "lazy": {
      if (seen.has(node)) return "unknown";
      const next = new Set(seen);
      next.add(node);
      return irToTsType(node.getter().__ir, side, next);
    }
  }
}

function reportDiagnostic(
  diag: AotDiagnostic,
  diagnostics: AotDiagnostic[],
  opts: InFileTransformOptions,
): void {
  diagnostics.push(diag);
  if (opts.onDiagnostic !== undefined) {
    opts.onDiagnostic(diag);
  } else if (diag.level === "warn" || diag.level === "error") {
    console.warn(`[schemora AOT ${diag.level}] ${diag.file}: ${diag.message}`);
  }
}

/**
 * In-file zero-split AOT transformer:
 * Rewrites `s.compile(...)` calls
 * into zero-eval AOT functions importing ONLY `schemora/runtime` (and `schemora/internal/schema` for custom closure deps)
 * with accurate SourceMap v3 generation, tsconfig `paths` resolution, and transitive watch tracking!
 */
export async function transformInFileCompile(
  source: string,
  filePath: string,
  opts: InFileTransformOptions = {},
): Promise<InFileTransformResult | null> {
  if (!mayContainCompileCall(source)) return null;

  const absFile = path.resolve(filePath);
  const sourceDir = path.dirname(absFile);
  const { imports, writes } = moduleFacts(source);
  const bindings = detectCompileBindings(imports, sourceDir, opts.coreImport);
  const calls = findCompileCalls(source, bindings);
  if (calls.length === 0) return null;

  const diagnostics: AotDiagnostic[] = [];
  const isTs = filePath.endsWith(".ts") || filePath.endsWith(".tsx") || filePath.endsWith(".mts");
  const watched = new Set<string>();
  const tsPaths = await loadTsConfigPaths(sourceDir, watched);
  const { decls, importEndOffset } = await extractTopLevelDecls(
    source,
    imports,
    writes,
    sourceDir,
    tsPaths,
    watched,
  );

  const neededDecls = new Set<TopDecl>();
  const visitedNames = new Set<string>();
  const queue: string[] = [];
  for (const c of calls) {
    if (!c.moduleScope) continue;
    for (const id of collectIdentifiers(c.schemaArgText + " " + (c.optsArgText ?? ""))) {
      if (!visitedNames.has(id)) {
        visitedNames.add(id);
        queue.push(id);
      }
    }
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const d = decls.get(id);
    if (d === undefined || neededDecls.has(d)) continue;
    neededDecls.add(d);
    if (!d.isImport) {
      for (const ref of collectIdentifiers(d.code)) {
        if (!visitedNames.has(ref)) {
          visitedNames.add(ref);
          queue.push(ref);
        }
      }
    }
  }

  const importStmts = [...new Set([...neededDecls].filter((d) => d.isImport).map((d) => d.code))];
  // Dependency discovery runs from users to definitions. Execute the selected
  // declarations in original source order, once per destructuring statement.
  const localStmts = [...new Set(decls.values())]
    .filter((d) => !d.isImport && neededDecls.has(d))
    .map((d) => d.code);

  const evalLines: string[] = [
    ...importStmts,
    ...localStmts,
    "export const __schemora_results = [",
    ...calls.map((c) =>
      !c.moduleScope
        ? '  {ok:false, error:"dynamic runtime scope"},'
        : `  (() => { try { return { ok: true, value: (${c.schemaArgText}), opts: (${c.optsArgText ?? "undefined"}) }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; } })(),`,
    ),
    "];",
  ];

  // Prefer creating ephemeral eval file in sourceDir so local node_modules resolve natively; fallback to os.tmpdir()
  const randId = crypto.randomBytes(8).toString("hex");
  let tmpFile = path.join(sourceDir, `.schemora-eval-${randId}.mts`);
  try {
    await fs.writeFile(tmpFile, evalLines.join("\n"), "utf8");
  } catch {
    tmpFile = path.join(os.tmpdir(), `schemora-eval-${randId}.mts`);
    await fs.writeFile(tmpFile, evalLines.join("\n"), "utf8");
  }

  let evaluatedResults: {
    ok: boolean;
    value?: unknown;
    opts?: CompileSchemaOptions;
    error?: string;
  }[];
  try {
    const mod = (await loadFreshSchemaModule(tmpFile, watched)) as {
      __schemora_results?: {
        ok: boolean;
        value?: unknown;
        opts?: CompileSchemaOptions;
        error?: string;
      }[];
    };
    evaluatedResults = mod.__schemora_results ?? [];
  } catch (err) {
    const msg = `Failed to evaluate schema expressions for AOT compilation (falling back to interpreter): ${err instanceof Error ? err.message : String(err)}`;
    reportDiagnostic(
      { level: opts.strictAot ? "error" : "warn", file: absFile, message: msg, cause: err },
      diagnostics,
      opts,
    );
    if (opts.strictAot) {
      throw new Error(`[schemora strictAot] ${absFile}: ${msg}`, { cause: err });
    }
    return null;
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
    watched.delete(tmpFile);
  }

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
  const intrinsics = [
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
  ].filter((name) => names.has(name));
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
    if (usedNames.has(uniqueName)) uniqueName = `${uniqueName}_${i}`;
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
    if (selectedMethods(options).has("encode"))
      fields.push(`encode: ${frag.fnNames.encode ?? "undefined"}`);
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
    if (intrinsics.length) {
      usedHelpers.add("intrinsics");
      locals.push(`const { ${intrinsics.join(", ")} } = ${prefix}_intrinsics;`);
    }
    if (frag.needsFailSentinel) locals.push("const _FAIL=Symbol();");
    for (const h of helpers) {
      usedHelpers.add(h);
      locals.push(`const _${h} = ${prefix}_${h};`);
    }
    locals.push(frag.body);
    let param = "",
      args = "";
    if (frag.fnNames.bindDeps !== undefined) {
      const rewrittenArg = rewriteSchemaRootInExpr(
        call.schemaArgText,
        bindings.sNames,
        prefix + "_s",
      );
      if (rewrittenArg.rewritten) needsPureSchemaImport = true;
      param = isTs ? "deps: readonly unknown[]" : "deps";
      args = `${prefix}_extractDeps(${rewrittenArg.code})`;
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
  const injected = `\n${preambleLines.join("\n")}\n`;
  const allEdits: TextEdit[] = [
    { start: importEndOffset, end: importEndOffset, code: injected },
    ...replacements,
  ];

  // Apply all edits cleanly from back to front
  const sortedDesc = [...allEdits].sort((a, b) => b.start - a.start || b.end - a.end);
  let finalCode = source;
  for (const edit of sortedDesc) {
    finalCode = finalCode.slice(0, edit.start) + edit.code + finalCode.slice(edit.end);
  }

  const map = generateSourceMap(source, allEdits, filePath);

  return {
    code: finalCode,
    map,
    compiledCount: replacements.length,
    watchedFiles: [...watched],
    diagnostics,
  };
}
