import type { NumberNode, StringNode, StringPattern, TemplatePart } from "./ast.ts";
import { FORMAT_PATTERNS } from "./format-patterns.ts";
import { checkFormatExtra } from "./formats.ts";
import { checkMultipleOf } from "./numbers.ts";

export function testPattern(re: StringPattern, value: string): boolean {
  if ("parts" in re) return matchTemplate(re.parts, value);
  if (!re.global && !re.sticky) return re.test(value);
  // @@search starts at offset zero and restores lastIndex, including on misses.
  return re[Symbol.search](value) >= 0;
}

// The interpreter builds one matcher per user pattern on first use. AOT
// uses the same span boundaries but emits the regex literal at build time.
// Assertions at both ends let e.g. /a|ab/ backtrack to consume the full part.
export function compileExpression<T>(
  input: RegExp,
  compile: (source: string, flags: string) => T,
): T {
  return compile(`(?<![\\s\\S])(?:${input.source})(?![\\s\\S])`, input.flags.replace(/[gy]/g, ""));
}

const expressions = new WeakMap<RegExp, RegExp>();

export function matchesNumberConstraints(node: NumberNode, value: number): boolean {
  if (Number.isNaN(value)) return false;
  if (node.finite && !Number.isFinite(value)) return false;
  if (node.safeInt ? !Number.isSafeInteger(value) : node.int && !Number.isInteger(value))
    return false;
  if (node.min !== undefined && value < node.min) return false;
  if (node.max !== undefined && value > node.max) return false;
  if (node.exclusiveMin !== undefined && value <= node.exclusiveMin) return false;
  if (node.exclusiveMax !== undefined && value >= node.exclusiveMax) return false;
  return node.multipleOf === undefined || checkMultipleOf(value, node.multipleOf);
}

export function matchesStringConstraints(
  node: Omit<StringNode, "pattern">,
  value: string,
): boolean {
  if (node.min !== undefined && value.length < node.min) return false;
  if (node.max !== undefined && value.length > node.max) return false;
  if (node.startsWith !== undefined && !value.startsWith(node.startsWith)) return false;
  if (node.endsWith !== undefined && !value.endsWith(node.endsWith)) return false;
  if (node.includes !== undefined && !value.includes(node.includes)) return false;
  if (
    node.format !== undefined &&
    (!FORMAT_PATTERNS[node.format].test(value) || !checkFormatExtra(node.format, value))
  ) {
    return false;
  }
  return true;
}

function accepts(part: TemplatePart, value: string): boolean {
  if (typeof part === "string") return part === value;
  if ("base" in part) {
    if (!accepts(part.base, value)) return false;
    const c = part.constraints;
    if (c.kind === "number") return matchesNumberConstraints(c, Number(value));
    if (c.kind === "bigint") {
      const n = BigInt(value);
      return (c.min === undefined || n >= c.min) && (c.max === undefined || n <= c.max);
    }
    return matchesStringConstraints(c, value);
  }
  if ("parts" in part) return matchTemplate(part.parts, value);
  if ("anyOf" in part) return part.anyOf.some((p) => accepts(p, value));
  if ("min" in part)
    return value.length >= part.min && (part.max === undefined || value.length <= part.max);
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
        const min = range ? Math.max(scanned + 1, start + range.min) : start;
        const max =
          range?.max !== undefined ? Math.min(value.length, start + range.max) : value.length;
        scanned = max;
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

// Distinct templates can share a regex projection but differ in part boundaries
// or semantic checks. Keep those distinct in compiler caches as well.
export function patternKey(re: StringPattern): string {
  return "parts" in re
    ? "template:" +
        JSON.stringify(re.parts, (_key, part: unknown) =>
          typeof part === "bigint"
            ? { bigint: String(part) }
            : typeof part === "number" && !Number.isFinite(part)
              ? { number: String(part) }
              : part && typeof part === "object" && "source" in part && "flags" in part
                ? { regexp: part.source, flags: part.flags }
                : part,
        )
    : re.source + "/" + re.flags;
}
