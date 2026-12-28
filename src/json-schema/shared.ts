import type { BuiltinFormat } from "../ir/format-patterns.ts";

export const DRAFT_2020_12_URI = "https://json-schema.org/draft/2020-12/schema";
export const DRAFT_2019_09_URI = "https://json-schema.org/draft/2019-09/schema";

const JSON_POINTER_TILDE_RE = /~/g;
const JSON_POINTER_SLASH_RE = /\//g;

export function escapeJsonPointerSegment(seg: string): string {
  return encodeURIComponent(
    seg.replace(JSON_POINTER_TILDE_RE, "~0").replace(JSON_POINTER_SLASH_RE, "~1"),
  );
}

// Only schema-valued positions establish URI scopes. Data inside const, enum,
// examples, etc. must never participate in reference resolution.
export const SCHEMA_MAP_KEYWORDS = [
  "$defs",
  "definitions",
  "properties",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
] as const;

export const SCHEMA_LIST_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;

export const SCHEMA_SINGLE_KEYWORDS = [
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
] as const;

export const JSON_SCHEMA_TO_IR_FORMAT: Readonly<Record<string, BuiltinFormat>> = {
  email: "email",
  uuid: "uuid",
  uri: "url",
  url: "url",
  date: "iso-date",
  "date-time": "iso-datetime",
  time: "iso-time",
  ipv4: "ipv4",
  ipv6: "ipv6",
  ulid: "ulid",
  base64: "base64",
  base64url: "base64url",
  jwt: "jwt",
  cuid2: "cuid2",
  nanoid: "nanoid",
  "hex-color": "hex-color",
  mac: "mac",
  e164: "e164",
  "ascii-id": "ascii-id",
};
