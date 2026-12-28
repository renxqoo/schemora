// Shared zero-dependency primitive utilities usable by every layer (`core`, `ir`, `runtime`, `compiler`, `driver`).

const INVALID_IDENT_CHARS_RE = /[^a-zA-Z0-9_$]/g;
const LEADING_DIGIT_RE = /^[0-9]/;

export function setSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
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

export function sanitizeIdent(name: string): string {
  const cleaned = name.replace(INVALID_IDENT_CHARS_RE, "_");
  return LEADING_DIGIT_RE.test(cleaned) || cleaned.length === 0 ? `_${cleaned}` : cleaned;
}
