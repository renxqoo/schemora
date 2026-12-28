// Shared RFC 9110 MIME parsing, matching, and rule-coverage helpers (zero external deps, Bun AOT safe).

export const MIME_RULE_RE =
  /^(?:\*\/\*|[!#$%&'*+\-.^_`|~0-9a-z]+\/(?:\*|[!#$%&'*+\-.^_`|~0-9a-z]+))$/;
export const MIME_ESSENCE_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+\/[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const WHITESPACE_RE = /\s/;

export function normalizeMimeList(mime: string | readonly string[]): readonly string[] {
  const raw = typeof mime === "string" ? [mime] : mime;
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const parts = entry.split(";");
    const essence = parts[0]!.trim().toLowerCase();
    if (!MIME_RULE_RE.test(essence)) {
      throw new RangeError(`Invalid MIME type: ${JSON.stringify(entry)}`);
    }
    const params = parts
      .slice(1)
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.length > 0);
    if (essence.includes("*") && params.length > 0) {
      throw new RangeError(
        `Wildcard MIME type cannot include parameters: ${JSON.stringify(entry)}`,
      );
    }
    const norm = params.length > 0 ? `${essence};${params.join(";")}` : essence;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  if (out.length === 0) throw new RangeError("MIME list must contain at least one type");
  return Object.freeze(out);
}

export function matchesMime(actual: string, allowed: readonly string[]): boolean {
  const parts = actual.split(";");
  const essence = parts[0]!.trim().toLowerCase();
  if (!MIME_ESSENCE_RE.test(essence)) return false;
  let normalized: string | undefined;
  for (let i = 0; i < allowed.length; i++) {
    const rule = allowed[i]!;
    if (rule === "*/*") {
      return true;
    } else if (rule.endsWith("/*")) {
      if (essence.startsWith(rule.slice(0, -1))) return true;
    } else if (rule.includes(";")) {
      if (normalized === undefined) {
        const params = parts
          .slice(1)
          .map((p) => p.trim().toLowerCase())
          .filter((p) => p.length > 0);
        normalized = params.length > 0 ? `${essence};${params.join(";")}` : essence;
      }
      if (normalized === rule) return true;
    } else if (essence === rule) {
      return true;
    }
  }
  return false;
}

export function isMimeCovered(rule: string, allowed: readonly string[]): boolean {
  if (allowed.includes(rule)) return true;
  const semi = rule.indexOf(";");
  const essence = semi === -1 ? rule : rule.slice(0, semi);
  const slash = essence.indexOf("/");
  const hasValidSlash =
    slash > 0 &&
    slash < essence.length - 1 &&
    essence.indexOf("/", slash + 1) === -1 &&
    !WHITESPACE_RE.test(essence);
  if (!hasValidSlash) return false;
  if (allowed.includes("*/*")) return true;
  if (rule === "*/*") return false;
  if (semi !== -1 && allowed.includes(essence)) return true;
  if (!essence.endsWith("/*")) {
    const prefix = essence.slice(0, slash);
    if (prefix !== "*" && allowed.includes(`${prefix}/*`)) return true;
  }
  return false;
}
