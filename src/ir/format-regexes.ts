// Shared built-in format regexes — module-top constants so Bun AOT compiles them at build time (zero TS100058).
// Kept separate from metadata so `schemora/internal/schema` never pulls format validator names into AOT bundles.
export const FORMAT_PATTERNS = {
  // RFC 5321 Mailbox. Quoted pairs escape exactly one printable ASCII
  // character. Address literals receive a semantic IP check in formats.ts.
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
