// Shared built-in format regexes — module-top constants so Bun AOT compiles them at build time (zero TS100058).
export const FORMAT_PATTERNS = {
  // RFC 5321 Mailbox. Quoted pairs escape exactly one printable ASCII
  // character. Address literals receive a semantic IP check below.
  email:
    /^(?:[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*|"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*")@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|\[(?:[0-9.]+|[iI][pP][vV]6:[a-fA-F0-9:.]+)\])$/,
  uuid: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  "iso-date": /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  "iso-datetime":
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/,
  "iso-time":
    /^(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/,
  // Strict http/https lexical pre-filter (rejects whitespace, raw backslashes, and empty/slash authority);
  // full RFC/WHATWG syntax (control chars, port bounds, IPv6 brackets, host validity) is checked by `validateHttpUrl`.
  url: /^https?:\/\/[^/\\?#\s][^\\\s]*$/i,
  "ascii-id": /^[a-zA-Z0-9_-]+$/,
  ipv4: /^(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/,
  ipv6: /^[0-9a-fA-F:.]{2,45}$/,
  ulid: /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i,
  base64: /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
  base64url: /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2,3})?$/,
  jwt: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
  cuid2: /^[a-z][0-9a-z]{23,31}$/,
  nanoid: /^[a-zA-Z0-9_-]{21}$/,
  "hex-color": /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/,
  mac: /^(?:(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}|(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2})$/,
  e164: /^\+[1-9]\d{1,14}$/,
} as const;

export type BuiltinFormat = keyof typeof FORMAT_PATTERNS;

// Formats statically proven to NEVER contain ", \, control chars (< 0x20), or UTF-16 surrogates
export const ESCAPE_FREE_FORMATS = new Set<BuiltinFormat>([
  "uuid",
  "iso-date",
  "iso-datetime",
  "iso-time",
  "ascii-id",
  "ipv4",
  "ipv6",
  "ulid",
  "base64",
  "base64url",
  "jwt",
  "cuid2",
  "nanoid",
  "hex-color",
  "mac",
  "e164",
]);

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function parseDigits(str: string, start: number, len: number): number {
  let n = 0;
  for (let i = 0; i < len; i++) {
    n = n * 10 + (str.charCodeAt(start + i) - 48);
  }
  return n;
}

/**
 * Pure arithmetic Gregorian calendar date check (works for year 0000..9999, zero Date allocation!).
 */
export function validateIsoCalendarDate(str: string): boolean {
  const year = parseDigits(str, 0, 4);
  const month = parseDigits(str, 5, 2);
  const day = parseDigits(str, 8, 2);
  if (month < 1 || month > 12 || day < 1) return false;
  let maxDay: number = DAYS_IN_MONTH[month]!;
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) {
    maxDay = 29;
  }
  return day <= maxDay;
}

/**
 * RFC 3339 date-time semantic check: validates Gregorian calendar date AND leap-second UTC alignment (23:59:60 UTC).
 */
export function validateIsoDateTime(str: string): boolean {
  if (!validateIsoCalendarDate(str)) return false;
  const sec = parseDigits(str, 17, 2);
  if (sec !== 60) return true;
  const hour = parseDigits(str, 11, 2);
  const minute = parseDigits(str, 14, 2);
  const lastChar = str.charCodeAt(str.length - 1);
  if (lastChar === 90 || lastChar === 122) {
    return hour === 23 && minute === 59;
  }
  const signChar = str.charCodeAt(str.length - 6);
  const offH = parseDigits(str, str.length - 5, 2);
  const offM = parseDigits(str, str.length - 2, 2);
  const offTotal = (signChar === 43 ? 1 : -1) * (offH * 60 + offM);
  const utcMinutes = (((hour * 60 + minute - offTotal) % 1440) + 1440) % 1440;
  return utcMinutes === 23 * 60 + 59;
}

/**
 * Strict RFC 4291 IPv6 validator (handles :: compression, embedded IPv4 tail, rejects zone IDs / triple colons / >8 hextets).
 */
export function validateIpv6(str: string): boolean {
  if (str.length < 2 || str.length > 45) return false;
  if (str.includes("%")) return false;
  const doubleColonIdx = str.indexOf("::");
  if (doubleColonIdx !== -1 && str.indexOf("::", doubleColonIdx + 2) !== -1) return false;

  const hasCompression = doubleColonIdx !== -1;
  const leftStr = hasCompression ? str.slice(0, doubleColonIdx) : str;
  const rightStr = hasCompression ? str.slice(doubleColonIdx + 2) : "";

  if (!hasCompression && (str.startsWith(":") || str.endsWith(":"))) return false;
  if (
    hasCompression &&
    (leftStr.startsWith(":") ||
      leftStr.endsWith(":") ||
      rightStr.startsWith(":") ||
      rightStr.endsWith(":"))
  ) {
    return false;
  }

  const leftParts = leftStr.length === 0 ? [] : leftStr.split(":");
  const rightParts = rightStr.length === 0 ? [] : rightStr.split(":");

  let totalGroups = 0;

  const isHexGroup = (g: string): boolean => {
    if (g.length < 1 || g.length > 4) return false;
    for (let i = 0; i < g.length; i++) {
      const c = g.charCodeAt(i);
      const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
      if (!ok) return false;
    }
    return true;
  };

  for (let i = 0; i < leftParts.length; i++) {
    const part = leftParts[i]!;
    if (!hasCompression && i === leftParts.length - 1 && part.includes(".")) {
      if (!FORMAT_PATTERNS.ipv4.test(part)) return false;
      totalGroups += 2;
    } else {
      if (!isHexGroup(part)) return false;
      totalGroups += 1;
    }
  }

  for (let i = 0; i < rightParts.length; i++) {
    const part = rightParts[i]!;
    if (i === rightParts.length - 1 && part.includes(".")) {
      if (!FORMAT_PATTERNS.ipv4.test(part)) return false;
      totalGroups += 2;
    } else {
      if (!isHexGroup(part)) return false;
      totalGroups += 1;
    }
  }

  return hasCompression ? totalGroups <= 7 : totalGroups === 8;
}

/**
 * RFC 3339 full-time semantic check: validates leap-second UTC alignment (23:59:60 UTC).
 */
export function validateIsoTime(str: string): boolean {
  const sec = parseDigits(str, 6, 2);
  if (sec !== 60) return true;
  const hour = parseDigits(str, 0, 2);
  const minute = parseDigits(str, 3, 2);
  const lastChar = str.charCodeAt(str.length - 1);
  if (lastChar === 90 || lastChar === 122) {
    return hour === 23 && minute === 59;
  }
  const signChar = str.charCodeAt(str.length - 6);
  const offH = parseDigits(str, str.length - 5, 2);
  const offM = parseDigits(str, str.length - 2, 2);
  const offTotal = (signChar === 43 ? 1 : -1) * (offH * 60 + offM);
  const utcMinutes = (((hour * 60 + minute - offTotal) % 1440) + 1440) % 1440;
  return utcMinutes === 23 * 60 + 59;
}

// Called after the lexical match. Only the domain can end in a bracket.
export function validateEmailDomain(value: string): boolean {
  if (value.length > 254) return false;
  if (!value.endsWith("]")) return true;
  const literal = value.slice(value.lastIndexOf("@") + 2, -1);
  return literal.slice(0, 5).toLowerCase() === "ipv6:"
    ? validateIpv6(literal.slice(5))
    : FORMAT_PATTERNS.ipv4.test(literal);
}

export function validateHttpUrl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function checkFormatExtra(fmt: BuiltinFormat, value: string): boolean {
  if (fmt === "iso-date") return validateIsoCalendarDate(value);
  if (fmt === "iso-datetime") return validateIsoDateTime(value);
  if (fmt === "iso-time") return validateIsoTime(value);
  if (fmt === "ipv6") return validateIpv6(value);
  if (fmt === "email") return validateEmailDomain(value);
  if (fmt === "url") return validateHttpUrl(value);
  return true;
}
