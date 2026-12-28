import { isJsonSafeString } from "../../core/utils.ts";
import type { IRNode, StringPattern, TemplatePart } from "../../ir/ast.ts";
import { ESCAPE_FREE_FORMATS } from "../../ir/format-patterns.ts";
import { hasUnescapedTrailingDollar } from "../../ir/regex.ts";

export function isJsonSafeCharCode(code: number): boolean {
  // Strictly printable ASCII excluding '"' (0x22) and '\' (0x5c)
  return code >= 0x20 && code <= 0x7e && code !== 0x22 && code !== 0x5c;
}

function isAsciiAlphaNum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

/**
 * Checks whether `\` + `next` is strictly proven to match only JSON-safe printable ASCII
 * characters (no `"`, no `\`, no control chars < 0x20, no surrogates).
 * Uses a strict ALLOWLIST (never a denylist):
 * - `\d` ([0-9]) and `\w` ([A-Za-z0-9_])
 * - Escaped safe non-alphanumeric ASCII punctuation (e.g. `\.`, `\-`, `\/`, `\+`, `\[`, `\]`, `\$`, `\^`)
 * Rejects `\0`-`\9`, `\b`, `\B`, `\c`, `\D`, `\f`, `\k`, `\n`, `\p`, `\P`, `\r`, `\s`, `\S`, `\t`, `\u`, `\v`, `\W`, `\x`, `\"`, `\\`.
 */
function isSafeRegexEscape(next: string): boolean {
  if (next === "d" || next === "w") return true;
  const code = next.charCodeAt(0);
  if (isAsciiAlphaNum(code)) return false;
  return isJsonSafeCharCode(code);
}

/**
 * Sound conservative static proof: returns true ONLY when every string matched by `re`
 * is mathematically guaranteed to contain zero `"`, `\`, control chars (<0x20), or UTF-16 surrogates.
 */
export function isRegexEscapeFree(re: StringPattern): boolean {
  if ("parts" in re) {
    // Prove safety for the executable parts. The JSON Schema projection
    // cannot preserve every flag, boundary or semantic format check.
    function safe(part: TemplatePart): boolean {
      if (typeof part === "string") return isJsonSafeString(part);
      if ("base" in part) return safe(part.base);
      if ("parts" in part) return part.parts.every(safe);
      if ("anyOf" in part) return part.anyOf.every(safe);
      if ("format" in part) return ESCAPE_FREE_FORMATS.has(part.format);
      if ("min" in part) return part.max === 0;
      return isRegexEscapeFree("expression" in part ? part.expression : part);
    }
    return re.parts.every(safe);
  }
  // Multiline (/m) breaks ^...$ whole-string anchoring; /v changes character class semantics
  if (re.multiline || re.flags.includes("v")) return false;
  const src = re.source;
  // Must be strictly anchored ^...$ with an UNESCAPED trailing $
  if (!src.startsWith("^") || !hasUnescapedTrailingDollar(src)) return false;

  const body = src.slice(1, -1);
  if (body.length === 0) return true;

  let i = 0;
  let inClass = false;
  let parenDepth = 0;
  let prevClassCode: number | null = null;

  while (i < body.length) {
    const ch = body[i]!;

    if (inClass) {
      if (ch === "]") {
        inClass = false;
        prevClassCode = null;
        i++;
        continue;
      }
      if (ch === "\\") {
        const next = body[i + 1];
        if (next === undefined) return false;
        if (!isSafeRegexEscape(next)) return false;
        prevClassCode = next === "d" || next === "w" ? null : next.charCodeAt(0);
        i += 2;
        continue;
      }
      if (ch === "-" && prevClassCode !== null && i + 1 < body.length && body[i + 1] !== "]") {
        const endChar = body[i + 1]!;
        if (endChar === "\\") return false;
        const endCode = endChar.charCodeAt(0);
        if (endCode < prevClassCode) return false;
        for (let c = prevClassCode; c <= endCode; c++) {
          if (!isJsonSafeCharCode(c)) return false;
        }
        prevClassCode = null;
        i += 2;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (!isJsonSafeCharCode(code)) return false;
      prevClassCode = code;
      i++;
      continue;
    }

    // Outside character class
    if (ch === "[") {
      if (body[i + 1] === "^") return false; // Negated class can match " or \ or control chars
      inClass = true;
      prevClassCode = null;
      i++;
      continue;
    }
    if (ch === ".") return false; // Dot matches " and \
    if (ch === "\\") {
      const next = body[i + 1];
      if (next === undefined) return false;
      if (!isSafeRegexEscape(next)) return false;
      i += 2;
      continue;
    }
    if (ch === "(") {
      if (body[i + 1] === "?") {
        // Only allow standard non-capturing groups (?:...); reject lookarounds & named/modifier groups
        if (body[i + 2] === ":") {
          parenDepth++;
          i += 3;
          continue;
        }
        return false;
      }
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) return false;
      parenDepth--;
      i++;
      continue;
    }
    if (ch === "|") {
      // Top-level unparenthesized `|` splits ^...$ anchoring (e.g. /^a|b$/ matches 'a"injected')!
      if (parenDepth === 0) return false;
      i++;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{" || ch === "}") {
      i++;
      continue;
    }
    // Reject embedded ^ or $ inside body conservatively
    if (ch === "^" || ch === "$") return false;
    const code = ch.charCodeAt(0);
    if (!isJsonSafeCharCode(code)) return false;
    i++;
  }

  return !inClass && parenDepth === 0;
}

export function isNodeStringEscapeFree(node: IRNode): boolean {
  switch (node.kind) {
    case "string": {
      if (node.format !== undefined && ESCAPE_FREE_FORMATS.has(node.format)) return true;
      if (node.pattern !== undefined && isRegexEscapeFree(node.pattern)) return true;
      return false;
    }
    case "literal":
      return typeof node.value === "string" && isJsonSafeString(node.value);
    case "enum":
      return node.values.every((v) => typeof v !== "string" || isJsonSafeString(v));
    case "refine":
    case "optional":
    case "readonly":
      return isNodeStringEscapeFree(node.inner);
    case "default":
      // Static default must itself be JSON-safe because defaultValue bypasses inner wire validation
      return (
        !node.isFactory &&
        typeof node.defaultValue === "string" &&
        isJsonSafeString(node.defaultValue) &&
        isNodeStringEscapeFree(node.inner)
      );
    default:
      return false;
  }
}
