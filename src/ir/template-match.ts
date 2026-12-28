import type { StringNode, StringPattern, TemplatePart } from "./ast.ts";
import { FORMAT_PATTERNS } from "./format-patterns.ts";
import { checkFormatExtra } from "./formats.ts";
import { matchesNumberConstraints, matchesStringConstraints } from "./predicates.ts";
import { compileExpression } from "./regex.ts";

export function testPattern(re: StringPattern, value: string): boolean {
  if ("parts" in re) return matchTemplate(re.parts, value);
  if (!re.global && !re.sticky) return re.test(value);
  // @@search starts at offset zero and restores lastIndex, including on misses.
  return re[Symbol.search](value) >= 0;
}

export function acceptsString(node: StringNode, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!matchesStringConstraints(node, value)) return false;
  if (node.pattern !== undefined && !testPattern(node.pattern, value)) return false;
  return true;
}

const expressions = new WeakMap<RegExp, RegExp>();

function compareDecimalToBigInt(value: string, bound: bigint): number {
  const neg = value.charCodeAt(0) === 45;
  let i = neg ? 1 : 0;
  while (i < value.length - 1 && value.charCodeAt(i) === 48) i++;
  const digits = value.slice(i);
  const vNeg = neg && digits !== "0";
  const bNeg = bound < 0n;
  if (vNeg !== bNeg) return vNeg ? -1 : 1;
  const bDigits = (bNeg ? -bound : bound).toString();
  if (digits.length !== bDigits.length) {
    const cmp = digits.length < bDigits.length ? -1 : 1;
    return vNeg ? -cmp : cmp;
  }
  if (digits === bDigits) return 0;
  const cmp = digits < bDigits ? -1 : 1;
  return vNeg ? -cmp : cmp;
}

function accepts(part: TemplatePart, value: string): boolean {
  if (typeof part === "string") return part === value;
  if ("base" in part) {
    if (!accepts(part.base, value)) return false;
    const c = part.constraints;
    if (c.kind === "number") return matchesNumberConstraints(c, Number(value));
    if (c.kind === "bigint") {
      return (
        (c.min === undefined || compareDecimalToBigInt(value, c.min) >= 0) &&
        (c.max === undefined || compareDecimalToBigInt(value, c.max) <= 0)
      );
    }
    return matchesStringConstraints(c, value);
  }
  if ("parts" in part) return matchTemplate(part.parts, value);
  if ("anyOf" in part) return part.anyOf.some((p) => accepts(p, value));
  if ("min" in part)
    return (
      value.length >= part.min &&
      (part.max === undefined || part.max === null || value.length <= part.max)
    );
  if ("format" in part)
    return FORMAT_PATTERNS[part.format].test(value) && checkFormatExtra(part.format, value);
  if ("expression" in part) {
    let matcher = expressions.get(part.expression);
    if (!matcher) {
      matcher = compileExpression(part.expression, RegExp);
      expressions.set(part.expression, matcher);
    }
    return matcher.test(value);
  }
  return part.test(value);
}

// At each boundary remember the reachable input offsets. Ambiguous prefixes
// can reach the same offset many ways, but each is processed only once.
export function matchTemplate(parts: readonly TemplatePart[], value: string): boolean {
  let offsets = new Set([0]);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!,
      next = parts[i + 1];
    const ends = new Set<number>();
    // Length-only parts accept intervals. Merge overlaps before scanning,
    // so each candidate offset in overlapping intervals is tested once.
    const range = typeof part !== "string" && "min" in part ? part : undefined;
    const rangeMin = range ? Math.max(0, Math.ceil(range.min)) : 0;
    const rangeMax =
      range?.max !== undefined && range.max !== null ? Math.floor(range.max) : value.length;
    if (range && rangeMin > rangeMax) return false;
    const starts = range && offsets.size > 1 ? [...offsets].sort((a, b) => a - b) : offsets;
    const literal = typeof next === "string" ? next : undefined;
    const finalStart =
      literal !== undefined && i + 2 === parts.length ? value.length - literal.length : undefined;
    let scanned = -1;
    for (const start of starts) {
      if (next === undefined) {
        if (accepts(part, value.slice(start))) return true;
      } else if (typeof part === "string") {
        if (value.startsWith(part, start)) ends.add(start + part.length);
      } else {
        const min = range ? Math.max(scanned + 1, start + rangeMin) : start;
        const max = range ? Math.min(value.length, start + rangeMax) : value.length;
        if (range && min <= max) scanned = max;
        const first = finalStart === undefined ? min : Math.max(min, finalStart);
        const last = finalStart === undefined ? max : Math.min(max, finalStart);
        for (let end = first; end <= last; end++) {
          if (literal !== undefined && !value.startsWith(literal, end)) continue;
          if (!ends.has(end) && (range || accepts(part, value.slice(start, end)))) ends.add(end);
        }
      }
    }
    if (!ends.size) return false;
    offsets = ends;
  }
  return offsets.has(value.length);
}
