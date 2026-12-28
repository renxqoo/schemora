import {
  BUILTIN_FORMAT_META,
  FORMAT_PATTERNS,
  type BuiltinFormat,
  type BuiltinFormatExtraHelper,
} from "./format-patterns.ts";

export {
  BUILTIN_FORMAT_META,
  ESCAPE_FREE_FORMATS,
  FORMAT_PATTERNS,
  type BuiltinFormat,
  type BuiltinFormatExtraHelper,
  type BuiltinFormatMeta,
} from "./format-patterns.ts";

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function parseDigits(str: string, start: number, len: number): number {
  let n = 0;
  for (let i = 0; i < len; i++) {
    n = n * 10 + (str.charCodeAt(start + i) - 48);
  }
  return n;
}

function isLeapSecondUtcMidnight(str: string, hour: number, minute: number): boolean {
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

function isHexGroup(g: string): boolean {
  if (g.length < 1 || g.length > 4) return false;
  for (let i = 0; i < g.length; i++) {
    const c = g.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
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
  if (parseDigits(str, 17, 2) !== 60) return true;
  return isLeapSecondUtcMidnight(str, parseDigits(str, 11, 2), parseDigits(str, 14, 2));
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
  if (parseDigits(str, 6, 2) !== 60) return true;
  return isLeapSecondUtcMidnight(str, parseDigits(str, 0, 2), parseDigits(str, 3, 2));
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

const EXTRA_VALIDATORS: Readonly<Record<BuiltinFormatExtraHelper, (value: string) => boolean>> = {
  validateIsoCalendarDate,
  validateIsoDateTime,
  validateIsoTime,
  validateIpv6,
  validateEmailDomain,
  validateHttpUrl,
};

export function checkFormatExtra(fmt: BuiltinFormat, value: string): boolean {
  const helper = BUILTIN_FORMAT_META[fmt].extraHelper;
  return helper === undefined ? true : EXTRA_VALIDATORS[helper](value);
}
