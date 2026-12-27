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

export function isJsonSafeString(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return false;
    }
  }
  return true;
}
