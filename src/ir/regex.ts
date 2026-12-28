import type { StringPattern } from "./ast.ts";

export function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function hasUnescapedTrailingDollar(src: string): boolean {
  if (!src.endsWith("$")) return false;
  let slashes = 0;
  for (let i = src.length - 2; i >= 0 && src[i] === "\\"; i--) slashes++;
  return slashes % 2 === 0;
}

// Isolate lastIndex even when the caller freezes or reuses a stateful pattern.
export function isolatePattern(re: RegExp): RegExp {
  return re.global || re.sticky ? structuredClone(re) : re;
}

export function patternSource(re: RegExp): string {
  // Removing y alone would turn "match at zero" into "search anywhere".
  return re.sticky ? `(?<![\\s\\S])(?:${re.source})` : re.source;
}

export function scopedPattern(re: RegExp, source = patternSource(re)): string {
  const flags = re.flags.replace(/[^ims]/g, "");
  return flags ? `(?${flags}:${source})` : source;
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
