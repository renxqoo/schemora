import { BUILTIN_FORMAT_META, type BuiltinFormat } from "../ir/format-patterns.ts";

export const DRAFT_2019_09_URI = "https://json-schema.org/draft/2019-09/schema";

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

const FORMAT_LOOKUP: Record<string, BuiltinFormat> = Object.create(null) as Record<
  string,
  BuiltinFormat
>;
for (const fmt of Object.keys(BUILTIN_FORMAT_META) as BuiltinFormat[]) {
  FORMAT_LOOKUP[BUILTIN_FORMAT_META[fmt].jsonSchemaFormat ?? fmt] = fmt;
}
// Convenience alias alongside RFC 3986 JSON Schema `format: "uri"`.
FORMAT_LOOKUP.url = "url";

export const JSON_SCHEMA_TO_IR_FORMAT: Readonly<Record<string, BuiltinFormat>> = FORMAT_LOOKUP;
