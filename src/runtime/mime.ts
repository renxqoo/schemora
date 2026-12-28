// Runtime RFC 9110 MIME matcher (kept separate from `src/ir/mime.ts` so pure-IR schema bundles never pull it in).

const MIME_ESSENCE_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+\/[!#$%&'*+\-.^_`|~0-9a-z]+$/;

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
