import {
  findMatchingClose,
  findMatchingTypeArgsClose,
  isAsiBoundary,
  isHorizontalSpaceCode,
  isIdentStart,
  matchKeywordAt,
  nonCodeEnd,
  readIdentEnd,
  scanStringLiteralEnd,
  scanTypeAnnotationToEq,
  skipTrivia,
} from "./lexer.ts";
import type { CompileCallSite, ModuleImport } from "./source-scan.ts";

export interface TopDecl {
  readonly names: readonly string[];
  readonly code: string;
  readonly isImport: boolean;
  readonly importInfo?: ModuleImport;
}

const RETURN_TYPE_BRACE_PREV_TOKENS = new Set([
  ":",
  "|",
  "&",
  "=>",
  "?",
  "readonly",
  "keyof",
  "typeof",
  "extends",
  "infer",
  "is",
  "asserts",
]);

const EXPR_START_BEFORE_LT = new Set([
  "=",
  "(",
  "[",
  "{",
  ",",
  "?",
  ":",
  "=>",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "async",
  "return",
  "yield",
  "await",
  "typeof",
  "void",
  "throw",
  "as",
  "satisfies",
]);

const NON_GENERIC_VALUE_KEYWORDS = new Set(["true", "false", "null", "this", "super", "LIT"]);

const TYPE_ARG_FOLLOWER_CHARS = new Set([
  "(",
  "[",
  "`",
  ".",
  ",",
  ";",
  ")",
  "}",
  "]",
  "|",
  "&",
  "?",
  ":",
  "!",
]);

function skipPatternDefaultExpr(
  src: string,
  start: number,
  limit: number,
  stopChar: string,
): number {
  let depth = 0;
  for (let i = start; i < limit;) {
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = Math.min(skip, limit);
      continue;
    }
    const ch = src[i]!;
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (depth === 0 && ch === stopChar) return i;
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && (ch === "," || ch === stopChar)) {
      return i;
    }
    i++;
  }
  return limit;
}

function parseBindingPattern(src: string, start: number, limit: number, out: string[]): number {
  const p = skipTrivia(src, start);
  if (p >= limit) return -1;

  const ch = src[p]!;
  if (ch === "{") {
    const close = findMatchingClose(src, p, "{", "}");
    if (close === -1 || close >= limit) return -1;
    let cur = p + 1;
    while (cur < close) {
      const iterStart = cur;
      cur = skipTrivia(src, cur);
      if (cur >= close) break;
      if (src[cur] === ",") {
        cur++;
        continue;
      }
      if (src.startsWith("...", cur)) {
        cur = parseBindingPattern(src, cur + 3, close, out);
        if (cur === -1 || cur <= iterStart) return -1;
        cur = skipTrivia(src, cur);
        if (cur < close) {
          if (src[cur] === ",") {
            cur = skipTrivia(src, cur + 1);
            if (cur < close) return -1;
          } else {
            return -1;
          }
        }
        continue;
      }

      let keyIdent: string | null = null;
      const code = src.charCodeAt(cur);
      if (src[cur] === "[") {
        const cb = findMatchingClose(src, cur, "[", "]");
        if (cb === -1 || cb >= close) return -1;
        cur = cb + 1;
      } else if (src[cur] === "'" || src[cur] === '"') {
        const strEnd = scanStringLiteralEnd(src, cur);
        if (strEnd > close) return -1;
        cur = strEnd;
      } else if (isIdentStart(code)) {
        const ke = Math.min(readIdentEnd(src, cur), close);
        keyIdent = src.slice(cur, ke);
        cur = ke;
      } else if (code >= 48 && code <= 57) {
        while (cur < close && src[cur] !== ":" && src[cur] !== "," && src[cur] !== "=") cur++;
      } else {
        return -1;
      }

      cur = skipTrivia(src, cur);
      if (src[cur] === ":") {
        cur = parseBindingPattern(src, cur + 1, close, out);
        if (cur === -1) return -1;
      } else if (keyIdent !== null) {
        out.push(keyIdent);
      } else {
        return -1;
      }

      cur = skipTrivia(src, cur);
      if (src[cur] === "=") {
        const afterDefault = skipPatternDefaultExpr(src, cur + 1, close, "}");
        if (afterDefault <= cur) return -1;
        cur = afterDefault;
        cur = skipTrivia(src, cur);
      }
      if (cur < close) {
        if (src[cur] !== ",") return -1;
        cur++;
      }
      if (cur <= iterStart) return -1;
    }
    return close + 1;
  }

  if (ch === "[") {
    const close = findMatchingClose(src, p, "[", "]");
    if (close === -1 || close >= limit) return -1;
    let cur = p + 1;
    while (cur < close) {
      const iterStart = cur;
      cur = skipTrivia(src, cur);
      if (cur >= close) break;
      if (src[cur] === ",") {
        cur++;
        continue;
      }
      let isRest = false;
      if (src.startsWith("...", cur)) {
        isRest = true;
        cur = parseBindingPattern(src, cur + 3, close, out);
      } else {
        cur = parseBindingPattern(src, cur, close, out);
      }
      if (cur === -1 || cur <= iterStart) return -1;
      cur = skipTrivia(src, cur);
      if (!isRest && src[cur] === "=") {
        const afterDefault = skipPatternDefaultExpr(src, cur + 1, close, "]");
        if (afterDefault <= cur) return -1;
        cur = afterDefault;
        cur = skipTrivia(src, cur);
      }
      if (cur < close) {
        if (isRest || src[cur] !== ",") return -1;
        cur++;
      }
      if (cur <= iterStart) return -1;
    }
    return close + 1;
  }

  if (isIdentStart(src.charCodeAt(p))) {
    const end = Math.min(readIdentEnd(src, p), limit);
    out.push(src.slice(p, end));
    return end;
  }

  return -1;
}

export function extractPatternBindingNames(pattern: string): string[] {
  const names: string[] = [];
  const end = parseBindingPattern(pattern, 0, pattern.length, names);
  if (end === -1 || skipTrivia(pattern, end) < pattern.length) return [];
  return names;
}

export function findFunctionBodyBrace(
  src: string,
  afterCloseParen: number,
): { open: number; close: number } | null {
  const len = src.length;
  let p = skipTrivia(src, afterCloseParen);
  if (p >= len) return null;
  if (src[p] === "{") {
    const close = findMatchingClose(src, p, "{", "}");
    return close === -1 ? null : { open: p, close };
  }
  if (src[p] !== ":") return null;

  p++;
  let prevToken = ":";
  while (p < len) {
    p = skipTrivia(src, p);
    if (p >= len) return null;
    const ch = src[p]!;
    if (ch === ";") return null;
    if (ch === "=" && src[p + 1] === ">") {
      prevToken = "=>";
      p += 2;
      continue;
    }
    if (ch === "(") {
      const close = findMatchingClose(src, p, "(", ")");
      if (close === -1) return null;
      prevToken = ")";
      p = close + 1;
      continue;
    }
    if (ch === "[") {
      const close = findMatchingClose(src, p, "[", "]");
      if (close === -1) return null;
      prevToken = "]";
      p = close + 1;
      continue;
    }
    if (ch === "<") {
      const close = findMatchingTypeArgsClose(src, p);
      if (close === -1) return null;
      prevToken = ">";
      p = close + 1;
      continue;
    }
    if (ch === "{") {
      const close = findMatchingClose(src, p, "{", "}");
      if (close === -1) return null;
      const after = skipTrivia(src, close + 1);
      if (src[after] === "=" && src[after + 1] === ">") return null;
      if (RETURN_TYPE_BRACE_PREV_TOKENS.has(prevToken)) {
        const nextCh = src[after];
        if (
          nextCh === "{" ||
          nextCh === "|" ||
          nextCh === "&" ||
          nextCh === "[" ||
          nextCh === "(" ||
          nextCh === ";" ||
          nextCh === ":" ||
          matchKeywordAt(src, after, "extends")
        ) {
          prevToken = "}";
          p = after;
          continue;
        }
      }
      return { open: p, close };
    }
    if (isIdentStart(ch.charCodeAt(0))) {
      const idEnd = readIdentEnd(src, p);
      prevToken = src.slice(p, idEnd);
      p = idEnd;
      continue;
    }
    const skip = nonCodeEnd(src, p);
    if (skip !== p) {
      prevToken = "LIT";
      p = skip;
      continue;
    }
    prevToken = ch;
    p++;
  }
  return null;
}

export function findClassBodyBrace(
  src: string,
  start: number,
): { open: number; close: number } | null {
  const len = src.length;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;

  for (let i = start; i < len;) {
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = skip;
      continue;
    }
    const ch = src[i]!;
    if (ch === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "<") angleDepth++;
    else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === "{" && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      const close = findMatchingClose(src, i, "{", "}");
      return close === -1 ? null : { open: i, close };
    }
    i++;
  }
  return null;
}

function isValidTypeArgsContent(
  src: string,
  openIdx: number,
  closeIdx: number,
  allowTypeParamDefault: boolean,
): boolean {
  let paren = 0;
  let brace = 0;
  let bracket = 0;

  for (let i = openIdx + 1; i < closeIdx;) {
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = Math.min(skip, closeIdx);
      continue;
    }
    const ch = src[i]!;
    if (ch === "=" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (paren === 0 && brace === 0 && bracket === 0) {
      const next = src[i + 1];
      if (ch === "=") {
        if (next === "=" || !allowTypeParamDefault) return false;
      } else if (
        ch === ";" ||
        ch === "+" ||
        (ch === "!" && next === "=") ||
        (ch === "&" && next === "&") ||
        (ch === "|" && next === "|") ||
        (ch === "?" && next === "?")
      ) {
        return false;
      }
    }
    i++;
  }

  return true;
}

function skipHorizontalTrivia(src: string, start: number): number {
  const len = src.length;
  let i = start;
  while (i < len) {
    const ch = src[i]!;
    if (isHorizontalSpaceCode(ch.charCodeAt(0))) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < len && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = i < len ? i + 2 : len;
      continue;
    }
    break;
  }
  return i;
}

function trySkipConstGenericArgs(src: string, ltIdx: number, lastToken: string): number {
  if (src[ltIdx + 1] === "<" || src[ltIdx + 1] === "=") return -1;
  const isExprStart = EXPR_START_BEFORE_LT.has(lastToken);
  const canHaveTypeArgs =
    isExprStart ||
    lastToken === ")" ||
    lastToken === "]" ||
    (lastToken.length > 0 &&
      isIdentStart(lastToken.charCodeAt(0)) &&
      !NON_GENERIC_VALUE_KEYWORDS.has(lastToken));
  if (!canHaveTypeArgs) return -1;

  const closeIdx = findMatchingTypeArgsClose(src, ltIdx);
  if (closeIdx === -1) return -1;
  if (src[closeIdx + 1] === "=") return -1;
  if (!isValidTypeArgsContent(src, ltIdx, closeIdx, isExprStart)) return -1;

  if (isExprStart) return closeIdx + 1;

  const afterGt = skipHorizontalTrivia(src, closeIdx + 1);
  if (afterGt >= src.length || src[afterGt] === "\n") return closeIdx + 1;
  const nextCh = src[afterGt]!;
  if (
    TYPE_ARG_FOLLOWER_CHARS.has(nextCh) ||
    (nextCh === "=" && src[afterGt + 1] === "=") ||
    matchKeywordAt(src, afterGt, "as") ||
    matchKeywordAt(src, afterGt, "satisfies")
  ) {
    return closeIdx + 1;
  }

  return -1;
}

function tryScanConstStatement(
  src: string,
  constKeywordStart: number,
  writes: ReadonlySet<string>,
  decls: Map<string, TopDecl>,
  calls: readonly CompileCallSite[],
): number {
  const len = src.length;
  let p = skipTrivia(src, constKeywordStart + 5);
  const entries: TopDecl[] = [];

  while (p < len) {
    const declStart = p;
    const names: string[] = [];
    const afterPattern = parseBindingPattern(src, p, len, names);
    if (afterPattern <= p || names.length === 0) return -1;

    const cur = skipTrivia(src, afterPattern);
    let eqIdx = -1;
    if (src[cur] === ":") {
      eqIdx = scanTypeAnnotationToEq(src, cur);
    } else if (src[cur] === "=" && src[cur + 1] !== "=" && src[cur + 1] !== ">") {
      eqIdx = cur;
    }
    if (eqIdx === -1) return -1;

    let j = eqIdx + 1;
    let bDepth = 0;
    let lastSig = "=";
    let lastToken = "=";
    let endedByComma = false;

    while (j < len) {
      const c = src[j]!;
      const code = c.charCodeAt(0);
      if (isHorizontalSpaceCode(code)) {
        j++;
        continue;
      }
      if (c === "\n") {
        if (bDepth === 0 && isAsiBoundary(src, j, lastSig)) break;
        j++;
        continue;
      }
      const skip = nonCodeEnd(src, j);
      if (skip !== j) {
        if (!(c === "/" && (src[j + 1] === "/" || src[j + 1] === "*"))) {
          lastSig = c;
          lastToken = "LIT";
        }
        j = skip;
        continue;
      }
      if (c === "=" && src[j + 1] === ">") {
        lastSig = ">";
        lastToken = "=>";
        j += 2;
        continue;
      }
      if (c === "<" && bDepth === 0) {
        const afterGeneric = trySkipConstGenericArgs(src, j, lastToken);
        if (afterGeneric !== -1) {
          lastSig = ">";
          lastToken = ">";
          j = afterGeneric;
          continue;
        }
      }
      if (c === "(" || c === "{" || c === "[") {
        bDepth++;
        lastSig = c;
        lastToken = c;
        j++;
        continue;
      }
      if (c === ")" || c === "}" || c === "]") {
        bDepth = Math.max(0, bDepth - 1);
        lastSig = c;
        lastToken = c;
        j++;
        continue;
      }
      if (c === "," && bDepth === 0) {
        endedByComma = true;
        break;
      }
      if (c === ";" && bDepth === 0) break;
      if (isIdentStart(code)) {
        const idEnd = readIdentEnd(src, j);
        lastToken = src.slice(j, idEnd);
        lastSig = "I";
        j = idEnd;
        continue;
      }
      if (code >= 48 && code <= 57) {
        let numEnd = j + 1;
        while (numEnd < len) {
          const nc = src.charCodeAt(numEnd);
          if (
            (nc >= 48 && nc <= 57) ||
            nc === 95 ||
            nc === 46 ||
            (nc >= 65 && nc <= 90) ||
            (nc >= 97 && nc <= 122)
          ) {
            numEnd++;
          } else {
            break;
          }
        }
        lastToken = "LIT";
        lastSig = "0";
        j = numEnd;
        continue;
      }
      lastSig = c;
      lastToken = c;
      j++;
    }

    if (src.slice(eqIdx + 1, j).trim().length === 0) return -1;

    const declaratorText = src.slice(declStart, j).trim();
    const containsCompileSite = calls.some((c) => c.start < j && c.end > declStart);
    if (declaratorText.length > 0 && !containsCompileSite && !names.some((n) => writes.has(n))) {
      entries.push({
        names,
        code: `const ${declaratorText}${declaratorText.includes("//") ? "\n" : ""};`,
        isImport: false,
      });
    }

    if (endedByComma) {
      p = skipTrivia(src, j + 1);
      continue;
    }

    for (const decl of entries) {
      for (const n of decl.names) decls.set(n, decl);
    }
    return src[j] === ";" ? j + 1 : j;
  }

  return -1;
}

function tryScanBlockDecl(src: string, declStart: number, decls: Map<string, TopDecl>): number {
  const len = src.length;
  let p = declStart;
  let codeStart = declStart;

  if (matchKeywordAt(src, p, "export")) {
    p = skipTrivia(src, p + 6);
    if (matchKeywordAt(src, p, "default")) p = skipTrivia(src, p + 7);
    codeStart = p;
  }

  if (
    (matchKeywordAt(src, p, "const") && matchKeywordAt(src, skipTrivia(src, p + 5), "enum")) ||
    matchKeywordAt(src, p, "enum")
  ) {
    let cur = matchKeywordAt(src, p, "const") ? skipTrivia(src, p + 5) : p;
    cur = skipTrivia(src, cur + 4);
    if (cur >= len || !isIdentStart(src.charCodeAt(cur))) return -1;
    const nameEnd = readIdentEnd(src, cur);
    const name = src.slice(cur, nameEnd);
    const braceStart = skipTrivia(src, nameEnd);
    if (src[braceStart] !== "{") return -1;
    const closeBrace = findMatchingClose(src, braceStart, "{", "}");
    if (closeBrace === -1) return -1;
    decls.set(name, { names: [name], code: src.slice(codeStart, closeBrace + 1), isImport: false });
    return closeBrace + 1;
  }

  if (
    (matchKeywordAt(src, p, "abstract") && matchKeywordAt(src, skipTrivia(src, p + 8), "class")) ||
    matchKeywordAt(src, p, "class")
  ) {
    let cur = matchKeywordAt(src, p, "abstract") ? skipTrivia(src, p + 8) : p;
    cur = skipTrivia(src, cur + 5);
    if (cur >= len || !isIdentStart(src.charCodeAt(cur))) return -1;
    const nameEnd = readIdentEnd(src, cur);
    const name = src.slice(cur, nameEnd);
    const body = findClassBodyBrace(src, nameEnd);
    if (body === null) return -1;
    decls.set(name, { names: [name], code: src.slice(codeStart, body.close + 1), isImport: false });
    return body.close + 1;
  }

  if (
    (matchKeywordAt(src, p, "async") && matchKeywordAt(src, skipTrivia(src, p + 5), "function")) ||
    matchKeywordAt(src, p, "function")
  ) {
    let cur = matchKeywordAt(src, p, "async") ? skipTrivia(src, p + 5) : p;
    cur = skipTrivia(src, cur + 8);
    if (src[cur] === "*") cur = skipTrivia(src, cur + 1);
    if (cur >= len || !isIdentStart(src.charCodeAt(cur))) return -1;
    const nameEnd = readIdentEnd(src, cur);
    const name = src.slice(cur, nameEnd);
    cur = skipTrivia(src, nameEnd);
    if (src[cur] === "<") {
      const typeEnd = findMatchingTypeArgsClose(src, cur);
      if (typeEnd === -1) return -1;
      cur = skipTrivia(src, typeEnd + 1);
    }
    if (src[cur] !== "(") return -1;
    const closeParen = findMatchingClose(src, cur, "(", ")");
    if (closeParen === -1) return -1;
    const body = findFunctionBodyBrace(src, closeParen + 1);
    if (body === null) return -1;
    decls.set(name, { names: [name], code: src.slice(codeStart, body.close + 1), isImport: false });
    return body.close + 1;
  }

  return -1;
}

/**
 * Extracts top-level import, `const` (including multi-declarator & nested destructuring),
 * `function` (including `async`/`function*`), `class` (including `abstract`), and `enum`
 * declarations in source order without performing any filesystem I/O.
 */
export function extractTopLevelDecls(
  src: string,
  importMatches: readonly ModuleImport[],
  writes: ReadonlySet<string>,
  calls: readonly CompileCallSite[] = [],
): { decls: Map<string, TopDecl>; importEndOffset: number } {
  const decls = new Map<string, TopDecl>();
  let importEndOffset = 0;

  for (const imp of importMatches) {
    importEndOffset = Math.max(importEndOffset, imp.end);
    if (imp.isTypeOnly || imp.bindings.length === 0) continue;
    const names = imp.bindings.map((b) => b.local);
    const decl: TopDecl = { names, code: imp.full, isImport: true, importInfo: imp };
    for (const b of names) decls.set(b, decl);
  }

  const len = src.length;
  let depth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let atStmtStart = true;
  let lastSigChar = "";

  for (let i = 0; i < len;) {
    const ch = src[i]!;
    if (isHorizontalSpaceCode(ch.charCodeAt(0))) {
      i++;
      continue;
    }
    if (ch === "\n") {
      if (
        depth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        isAsiBoundary(src, i, lastSigChar)
      ) {
        atStmtStart = true;
      }
      i++;
      continue;
    }

    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      if (!(ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
        atStmtStart = false;
        lastSigChar = ch;
      }
      i = skip;
      continue;
    }

    if (depth === 0 && parenDepth === 0 && bracketDepth === 0 && atStmtStart) {
      const blockEnd = tryScanBlockDecl(src, i, decls);
      if (blockEnd !== -1) {
        i = blockEnd;
        atStmtStart = true;
        lastSigChar = "}";
        continue;
      }

      let constStart = i;
      if (matchKeywordAt(src, constStart, "export")) {
        constStart = skipTrivia(src, constStart + 6);
      }
      if (
        matchKeywordAt(src, constStart, "const") &&
        !matchKeywordAt(src, skipTrivia(src, constStart + 5), "enum")
      ) {
        const nextIdx = tryScanConstStatement(src, constStart, writes, decls, calls);
        if (nextIdx !== -1) {
          i = nextIdx;
          atStmtStart = true;
          lastSigChar = ";";
          continue;
        }
      }
    }

    if (ch === "{") {
      depth++;
      atStmtStart = false;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      atStmtStart = depth === 0 && parenDepth === 0 && bracketDepth === 0;
    } else if (ch === "(") {
      parenDepth++;
      atStmtStart = false;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      atStmtStart = false;
    } else if (ch === "[") {
      bracketDepth++;
      atStmtStart = false;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      atStmtStart = false;
    } else if (ch === ";") {
      atStmtStart = depth === 0 && parenDepth === 0 && bracketDepth === 0;
    } else {
      atStmtStart = false;
    }
    lastSigChar = ch;
    i++;
  }

  return { decls, importEndOffset };
}
