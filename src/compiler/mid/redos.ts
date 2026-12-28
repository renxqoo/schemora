import type { StringPattern, TemplatePart } from "../../ir/ast.ts";

const ADJACENT_WILDCARDS_RE = /(?<!\\)\.[*+]\??(?<!\\)\.[*+]/;

/**
 * Inspects a `{...}` quantifier starting at `src[idx] === '{'`.
 * Returns `{ isVariable, endIdx }` where `isVariable` is false for fixed counts like `{4}` or `{2}`,
 * and true for unbounded/variable ranges like `{1,}`, `{1,10}`.
 */
export function parseBraceQuantifier(
  src: string,
  idx: number,
): { isVariable: boolean; endIdx: number } | null {
  let j = idx + 1;
  const startMin = j;
  while (j < src.length && src[j]! >= "0" && src[j]! <= "9") j++;
  if (j === startMin) return null;
  if (src[j] === "}") return { isVariable: false, endIdx: j };
  if (src[j] !== ",") return null;
  const minVal = Number.parseInt(src.slice(startMin, j), 10);
  j++;
  const startMax = j;
  while (j < src.length && src[j]! >= "0" && src[j]! <= "9") j++;
  if (src[j] !== "}") return null;
  if (j === startMax) return { isVariable: true, endIdx: j }; // {m,} unbounded
  const maxVal = Number.parseInt(src.slice(startMax, j), 10);
  return { isVariable: minVal !== maxVal, endIdx: j };
}

function inspectTemplateParts(parts: readonly TemplatePart[]): string | null {
  for (const part of parts) {
    if (typeof part === "string") continue;
    const risk =
      "base" in part
        ? inspectTemplateParts([part.base])
        : "expression" in part
          ? detectReDoSRisk(part.expression)
          : "parts" in part
            ? inspectTemplateParts(part.parts)
            : "anyOf" in part
              ? inspectTemplateParts(part.anyOf)
              : null;
    if (risk !== null) return risk;
  }
  return null;
}

/**
 * Static heuristic for catastrophic backtracking (ReDoS):
 * 1. Nested variable/unbounded quantifiers like `(a+)+`, `([a-z]+)*`, `(.*a){2,}` — while NOT falsely
 *    flagging fixed-length sub-atoms like `(?:[A-Za-z0-9+/]{4})*` (base64) or `(?:[0-9]{2}-){3}`.
 * 2. Overlapping alternation inside an unbounded quantifier like `(a|a)+` or `(a|aa)+`.
 * 3. Adjacent unbounded wildcards like `.*.*` or `.+.+`.
 */
export function detectReDoSRisk(re: StringPattern): string | null {
  // Templates execute the parts independently. Only custom expressions run
  // user-defined regexes. The JSON Schema projection is never executed here.
  if ("parts" in re) {
    return inspectTemplateParts(re.parts);
  }
  const src = re.source;
  const groupStack: { hasVarQuant: boolean; startIdx: number; hasTopAlt: boolean }[] = [];
  let inClass = false;

  // Adjacent unbounded wildcards `.*.*` / `.+.+` / `.*.+`
  if (ADJACENT_WILDCARDS_RE.test(src)) {
    return `Pattern /${src}/${re.flags} contains adjacent unbounded wildcards (potential ReDoS)`;
  }

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      let bodyStart = i + 1;
      if (src[bodyStart] === "?") {
        if (src[bodyStart + 1] === ":") bodyStart += 2;
      }
      groupStack.push({ hasVarQuant: false, startIdx: bodyStart, hasTopAlt: false });
      continue;
    }
    if (ch === "|" && groupStack.length > 0) {
      groupStack[groupStack.length - 1]!.hasTopAlt = true;
      continue;
    }
    if (ch === ")") {
      const frame = groupStack.pop();
      if (frame === undefined) continue;
      const next = src[i + 1];
      let outerVarQuant = false;
      if (next === "+" || next === "*") {
        outerVarQuant = true;
      } else if (next === "{") {
        const q = parseBraceQuantifier(src, i + 1);
        if (q !== null && q.isVariable) outerVarQuant = true;
      }

      if (frame.hasVarQuant && outerVarQuant) {
        return `Pattern /${src}/${re.flags} contains nested quantifiers (potential ReDoS)`;
      }

      // Check overlapping alternation inside an unbounded quantifier: e.g. (a|a)+, (a|aa)+, (ab|a)+
      if (frame.hasTopAlt && outerVarQuant) {
        const groupBody = src.slice(frame.startIdx, i);
        const alts = groupBody.split("|");
        if (alts.length >= 2 && alts.every((a) => !a.includes("(") && !a.includes("["))) {
          for (let a = 0; a < alts.length; a++) {
            for (let b = a + 1; b < alts.length; b++) {
              const s1 = alts[a]!;
              const s2 = alts[b]!;
              if (s1.length > 0 && s2.length > 0 && (s1.startsWith(s2) || s2.startsWith(s1))) {
                return `Pattern /${src}/${re.flags} contains overlapping alternation inside quantifier (potential ReDoS)`;
              }
            }
          }
        }
      }

      if ((frame.hasVarQuant || outerVarQuant) && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasVarQuant = true;
      }
      continue;
    }
    if ((ch === "+" || ch === "*") && groupStack.length > 0) {
      groupStack[groupStack.length - 1]!.hasVarQuant = true;
    } else if (ch === "{" && groupStack.length > 0) {
      const q = parseBraceQuantifier(src, i);
      if (q !== null) {
        if (q.isVariable) {
          groupStack[groupStack.length - 1]!.hasVarQuant = true;
        }
        i = q.endIdx;
      }
    }
  }
  return null;
}
