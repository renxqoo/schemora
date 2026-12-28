const CONTINUATION_START_RE = /^(?:\.|[?]\.|\?|:|&&|\|\||\?\?)/;
const NEW_STMT_START_RE =
  /^(?:export\b|const\b|let\b|var\b|function\b|async\b|abstract\b|class\b|enum\b|type\b|interface\b|import\b|if\b|for\b|while\b|return\b|switch\b|try\b|throw\b|do\b|declare\b)/;

const REGEX_PRECEDING_CHARS = new Set([
  ",",
  ":",
  "=",
  "!",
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

const EXPR_REGEX_KEYWORDS = new Set([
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
  "default",
  "instanceof",
]);

const STMT_REGEX_KEYWORDS = new Set(["else", "do"]);

const PAREN_HEADER_KEYWORDS = new Set(["if", "while", "for", "with"]);

const NON_CODE_CACHE_MAX = 8;
const nonCodeCache: { src: string; map: Map<number, number> }[] = [];

type LexPrevKind =
  | "start"
  | "expr-op"
  | "expr-kw"
  | "stmt-kw"
  | "paren-header"
  | "open-bracket"
  | "open-brace"
  | "stmt-sep"
  | "arrow"
  | "value"
  | "block-close";

const ASI_BLOCKING_PREV_CHARS = new Set(["=", ",", ".", "?", ":", "+", "-", "*", "&", "|"]);

export function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

export function isIdentChar(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

export function isWhitespaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 0xfeff;
}

export function isHorizontalSpaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 13;
}

export function readIdentEnd(src: string, start: number): number {
  let i = start;
  const len = src.length;
  while (i < len && isIdentChar(src.charCodeAt(i))) i++;
  return i;
}

export function matchKeywordAt(src: string, idx: number, kw: string): boolean {
  if (!src.startsWith(kw, idx)) return false;
  const after = idx + kw.length;
  return after >= src.length || !isIdentChar(src.charCodeAt(after));
}

export function skipTrivia(src: string, start: number): number {
  const len = src.length;
  let i = start;
  while (i < len) {
    const code = src.charCodeAt(i);
    if (isWhitespaceCode(code)) {
      i++;
      continue;
    }
    if (code === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < len && src.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
        i = i < len ? i + 2 : len;
        continue;
      }
    }
    break;
  }
  return i;
}

function scanRegexBodyEnd(src: string, slashIdx: number): number {
  const len = src.length;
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
      while (end + 1 < len && isAsciiLetter(src.charCodeAt(end + 1))) end++;
      return end;
    }
    i++;
  }
  return -1;
}

export function scanStringLiteralEnd(src: string, quoteIdx: number): number {
  const len = src.length;
  const q = src[quoteIdx]!;
  let i = quoteIdx + 1;
  while (i < len) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === q) return i + 1;
    i++;
  }
  return len;
}

/**
 * Single linear forward lexical pass recording every comment, string literal, regex
 * literal, and template literal span (including tokens nested inside template `${...}`).
 * Forward state tracking avoids backward-scan ambiguity around comments, strings,
 * templates, member accesses (`cfg.in / 2`), and statement-header parens (`if (x) /re/`).
 */
function buildNonCodeMap(src: string): Map<number, number> {
  const map = new Map<number, number>();
  const len = src.length;
  let canStartRegex = true;
  let afterDot = false;
  let prevKind: LexPrevKind = "start";
  const parenStack: boolean[] = [];
  const braceStack: ("template" | "obj" | "block")[] = [];
  const tplStartStack: number[] = [];

  const scanTemplateTail = (startIdx: number, tplStart: number): number => {
    let j = startIdx;
    while (j < len) {
      const ch = src[j]!;
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "$" && src[j + 1] === "{") {
        braceStack.push("template");
        tplStartStack.push(tplStart);
        canStartRegex = true;
        afterDot = false;
        prevKind = "expr-op";
        return j + 2;
      }
      if (ch === "`") {
        map.set(tplStart, j + 1);
        canStartRegex = false;
        afterDot = false;
        prevKind = "value";
        return j + 1;
      }
      j++;
    }
    map.set(tplStart, len);
    canStartRegex = false;
    afterDot = false;
    prevKind = "value";
    return len;
  };

  let i = 0;
  while (i < len) {
    const code = src.charCodeAt(i);
    if (isWhitespaceCode(code)) {
      i++;
      continue;
    }
    const ch = src[i]!;

    if (ch === "/") {
      const next = src[i + 1];
      if (next === "/") {
        let j = i + 2;
        while (j < len && src.charCodeAt(j) !== 10) j++;
        map.set(i, j);
        i = j;
        continue;
      }
      if (next === "*") {
        let j = i + 2;
        while (j < len && !(src.charCodeAt(j) === 42 && src.charCodeAt(j + 1) === 47)) j++;
        const end = j < len ? j + 2 : len;
        map.set(i, end);
        i = end;
        continue;
      }
      if (canStartRegex) {
        const reEnd = scanRegexBodyEnd(src, i);
        if (reEnd !== -1) {
          map.set(i, reEnd + 1);
          i = reEnd + 1;
          canStartRegex = false;
          afterDot = false;
          prevKind = "value";
          continue;
        }
      }
      i += next === "=" ? 2 : 1;
      canStartRegex = true;
      afterDot = false;
      prevKind = "expr-op";
      continue;
    }

    if (ch === "'" || ch === '"') {
      const end = scanStringLiteralEnd(src, i);
      map.set(i, end);
      i = end;
      canStartRegex = false;
      afterDot = false;
      prevKind = "value";
      continue;
    }

    if (ch === "`") {
      i = scanTemplateTail(i + 1, i);
      continue;
    }

    if (ch === "(") {
      parenStack.push(prevKind === "paren-header");
      canStartRegex = true;
      afterDot = false;
      prevKind = "expr-op";
      i++;
      continue;
    }

    if (ch === ")") {
      const wasHeader = parenStack.pop() ?? false;
      canStartRegex = wasHeader;
      prevKind = wasHeader ? "stmt-kw" : "value";
      afterDot = false;
      i++;
      continue;
    }

    if (ch === "{") {
      const isObj = prevKind === "expr-op" || prevKind === "expr-kw" || prevKind === "open-bracket";
      braceStack.push(isObj ? "obj" : "block");
      canStartRegex = true;
      afterDot = false;
      prevKind = "open-brace";
      i++;
      continue;
    }

    if (ch === "}") {
      const kind = braceStack.pop();
      if (kind === "template") {
        const tplStart = tplStartStack.pop()!;
        i = scanTemplateTail(i + 1, tplStart);
        continue;
      }
      if (kind === "obj") {
        canStartRegex = false;
        prevKind = "value";
      } else {
        canStartRegex = true;
        prevKind = "block-close";
      }
      afterDot = false;
      i++;
      continue;
    }

    if (ch === "[") {
      canStartRegex = true;
      afterDot = false;
      prevKind = "open-bracket";
      i++;
      continue;
    }

    if (ch === "]") {
      canStartRegex = false;
      afterDot = false;
      prevKind = "value";
      i++;
      continue;
    }

    if (ch === ";") {
      canStartRegex = true;
      afterDot = false;
      prevKind = "stmt-sep";
      i++;
      continue;
    }

    if (ch === ".") {
      if (src[i + 1] === "." && src[i + 2] === ".") {
        canStartRegex = true;
        afterDot = false;
        prevKind = "expr-op";
        i += 3;
      } else {
        canStartRegex = false;
        afterDot = true;
        prevKind = "value";
        i++;
      }
      continue;
    }

    if (ch === "#") {
      canStartRegex = false;
      afterDot = true;
      prevKind = "value";
      i++;
      continue;
    }

    if (ch === "?") {
      const next = src[i + 1];
      const next2 = src.charCodeAt(i + 2);
      if (next === "." && !(next2 >= 48 && next2 <= 57)) {
        canStartRegex = false;
        afterDot = true;
        prevKind = "value";
        i += 2;
      } else {
        canStartRegex = true;
        afterDot = false;
        prevKind = "expr-op";
        i++;
      }
      continue;
    }

    if (ch === "=" && src[i + 1] === ">") {
      canStartRegex = true;
      afterDot = false;
      prevKind = "arrow";
      i += 2;
      continue;
    }

    if ((ch === "+" && src[i + 1] === "+") || (ch === "-" && src[i + 1] === "-")) {
      canStartRegex = false;
      afterDot = false;
      prevKind = "value";
      i += 2;
      continue;
    }

    if (REGEX_PRECEDING_CHARS.has(ch)) {
      canStartRegex = true;
      afterDot = false;
      prevKind = "expr-op";
      i++;
      continue;
    }

    if (isIdentStart(code)) {
      const end = readIdentEnd(src, i);
      if (afterDot) {
        canStartRegex = false;
        prevKind = "value";
      } else {
        const word = src.slice(i, end);
        if (PAREN_HEADER_KEYWORDS.has(word)) {
          canStartRegex = false;
          prevKind = "paren-header";
        } else if (STMT_REGEX_KEYWORDS.has(word)) {
          canStartRegex = true;
          prevKind = "stmt-kw";
        } else if (EXPR_REGEX_KEYWORDS.has(word)) {
          canStartRegex = true;
          prevKind = "expr-kw";
        } else {
          canStartRegex = false;
          prevKind = "value";
        }
      }
      afterDot = false;
      i = end;
      continue;
    }

    if (code >= 48 && code <= 57) {
      const isHex = ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X");
      let j = i + 1;
      while (j < len) {
        const c = src.charCodeAt(j);
        if (isIdentChar(c) || c === 46) {
          j++;
          if (!isHex && (c === 101 || c === 69) && (src[j] === "+" || src[j] === "-")) j++;
          continue;
        }
        break;
      }
      canStartRegex = false;
      afterDot = false;
      prevKind = "value";
      i = j;
      continue;
    }

    canStartRegex = false;
    afterDot = false;
    prevKind = "value";
    i++;
  }

  while (tplStartStack.length > 0) {
    map.set(tplStartStack.pop()!, len);
  }
  return map;
}

function getNonCodeMap(src: string): Map<number, number> {
  for (let i = nonCodeCache.length - 1; i >= 0; i--) {
    const entry = nonCodeCache[i]!;
    if (entry.src === src) return entry.map;
  }
  const map = buildNonCodeMap(src);
  nonCodeCache.push({ src, map });
  if (nonCodeCache.length > NON_CODE_CACHE_MAX) nonCodeCache.shift();
  return map;
}

/**
 * If `start` begins a comment, regex literal, string literal, or template literal,
 * returns the offset immediately after that non-code token (for `//`, stops right
 * before `\n` so ASI boundary checks still see line endings). Otherwise returns `start`.
 */
export function nonCodeEnd(src: string, start: number): number {
  const ch = src[start];
  if (ch !== "/" && ch !== "'" && ch !== '"' && ch !== "`") return start;
  return getNonCodeMap(src).get(start) ?? start;
}

export function findMatchingClose(
  src: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 0;
  const len = src.length;
  for (let i = openIdx; i < len; i++) {
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    const ch = src[i]!;
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Matches `<...>` TypeScript type arguments/parameters while ignoring `=>` arrow
 * tokens so function types like `<Schema<(x: number) => boolean>>` do not close early.
 */
export function findMatchingTypeArgsClose(src: string, openIdx: number): number {
  if (src[openIdx] !== "<") return -1;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  const len = src.length;
  for (let i = openIdx; i < len; i++) {
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    const ch = src[i]!;
    if (ch === "=" && src[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") {
      if (parenDepth === 0) return -1;
      parenDepth--;
    } else if (ch === "[") bracketDepth++;
    else if (ch === "]") {
      if (bracketDepth === 0) return -1;
      bracketDepth--;
    } else if (ch === "{") braceDepth++;
    else if (ch === "}") {
      if (braceDepth === 0) return -1;
      braceDepth--;
    } else if (ch === ";" && braceDepth === 0) return -1;
    else if (ch === "<") angleDepth++;
    else if (ch === ">") {
      angleDepth--;
      if (angleDepth === 0) {
        return parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 ? i : -1;
      }
    }
  }
  return -1;
}

/**
 * Scans a TypeScript type annotation starting at `:` until the top-level initializer `=`
 * (ignoring `=>`, `==`, nested `()`, `{}`, `[]`, `<>`, strings, and comments).
 */
export function scanTypeAnnotationToEq(src: string, colonIdx: number): number {
  const len = src.length;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;

  for (let i = colonIdx + 1; i < len; i++) {
    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    const ch = src[i]!;
    if (ch === "=" && src[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") {
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) return -1;
      parenDepth--;
    } else if (ch === "{") braceDepth++;
    else if (ch === "}") {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) return -1;
      braceDepth--;
    } else if (ch === "[") bracketDepth++;
    else if (ch === "]") {
      if (bracketDepth === 0 && parenDepth === 0 && braceDepth === 0 && angleDepth === 0) return -1;
      bracketDepth--;
    } else if (ch === "<") angleDepth++;
    else if (ch === ">") {
      angleDepth = Math.max(0, angleDepth - 1);
    } else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      if (ch === "=" && src[i + 1] !== "=") return i;
      if (ch === ";" || ch === ",") return -1;
    }
  }
  return -1;
}

/** Splits top-level comma-separated call arguments safely (respecting nesting, strings, regexes, comments). */
export function splitTopLevelArgs(argBody: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  const len = argBody.length;
  for (let i = 0; i < len; i++) {
    const skip = nonCodeEnd(argBody, i);
    if (skip !== i) {
      i = skip - 1;
      continue;
    }
    const ch = argBody[i]!;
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

export function isAsiBoundary(src: string, newlineIdx: number, prevSigChar?: string): boolean {
  if (prevSigChar !== undefined) {
    if (ASI_BLOCKING_PREV_CHARS.has(prevSigChar)) return false;
  } else {
    let k = newlineIdx - 1;
    while (k >= 0 && isHorizontalSpaceCode(src.charCodeAt(k))) k--;
    if (k >= 0 && ASI_BLOCKING_PREV_CHARS.has(src[k]!)) return false;
  }

  const nextStart = skipTrivia(src, newlineIdx + 1);
  if (nextStart >= src.length) return true;
  if (src[nextStart] === "}") return true;
  const rest = src.slice(nextStart);
  if (CONTINUATION_START_RE.test(rest)) return false;
  return NEW_STMT_START_RE.test(rest);
}

function collectIdentifiersInto(src: string, start: number, end: number, ids: Set<string>): void {
  let prevWasMemberDot = false;
  for (let i = start; i < end;) {
    const ch = src[i]!;
    if (isWhitespaceCode(ch.charCodeAt(0))) {
      i++;
      continue;
    }
    if (ch === "`") {
      prevWasMemberDot = false;
      let j = i + 1;
      while (j < end) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === "$" && src[j + 1] === "{") {
          const closeBrace = findMatchingClose(src, j + 1, "{", "}");
          if (closeBrace === -1 || closeBrace >= end) return;
          collectIdentifiersInto(src, j + 2, closeBrace, ids);
          j = closeBrace + 1;
          continue;
        }
        if (src[j] === "`") {
          j++;
          break;
        }
        j++;
      }
      i = j;
      continue;
    }

    const skip = nonCodeEnd(src, i);
    if (skip !== i) {
      if (!(ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
        prevWasMemberDot = false;
      }
      i = Math.min(skip, end);
      continue;
    }

    if (ch === ".") {
      const isSpread = src[i + 1] === "." && src[i + 2] === ".";
      prevWasMemberDot = !isSpread;
      i += isSpread ? 3 : 1;
      continue;
    }

    if (isIdentStart(ch.charCodeAt(0))) {
      const idEnd = Math.min(readIdentEnd(src, i), end);
      if (!prevWasMemberDot) {
        ids.add(src.slice(i, idEnd));
      }
      prevWasMemberDot = false;
      i = idEnd;
      continue;
    }

    prevWasMemberDot = false;
    i++;
  }
}

/**
 * Scanner-driven identifier collector: skips comments, strings, regexes, static template
 * text, and `.prop` member access names while descending into template `${...}` expressions.
 */
export function collectIdentifiers(expr: string): Set<string> {
  const ids = new Set<string>();
  collectIdentifiersInto(expr, 0, expr.length, ids);
  return ids;
}
