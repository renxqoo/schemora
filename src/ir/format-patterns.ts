import { FORMAT_PATTERNS, type BuiltinFormat } from "./format-regexes.ts";

export { FORMAT_PATTERNS, type BuiltinFormat };

export type BuiltinFormatExtraHelper =
  | "validateIsoCalendarDate"
  | "validateIsoDateTime"
  | "validateIsoTime"
  | "validateIpv6"
  | "validateEmailDomain"
  | "validateHttpUrl";

export interface BuiltinFormatMeta {
  /** Statically proven never to contain `"`, `\`, control chars (< 0x20), or UTF-16 surrogates. */
  readonly escapeFree: boolean;
  /** Semantic validator invoked after the lexical regex matches. */
  readonly extraHelper?: BuiltinFormatExtraHelper;
  /** JSON Schema `format` name when different from the BuiltinFormat key. */
  readonly jsonSchemaFormat?: string;
}

export const BUILTIN_FORMAT_META: Readonly<Record<BuiltinFormat, BuiltinFormatMeta>> = {
  email: { escapeFree: false, extraHelper: "validateEmailDomain" },
  uuid: { escapeFree: true },
  "iso-date": {
    escapeFree: true,
    extraHelper: "validateIsoCalendarDate",
    jsonSchemaFormat: "date",
  },
  "iso-datetime": {
    escapeFree: true,
    extraHelper: "validateIsoDateTime",
    jsonSchemaFormat: "date-time",
  },
  "iso-time": {
    escapeFree: true,
    extraHelper: "validateIsoTime",
    jsonSchemaFormat: "time",
  },
  url: {
    escapeFree: false,
    extraHelper: "validateHttpUrl",
    jsonSchemaFormat: "uri",
  },
  "ascii-id": { escapeFree: true },
  ipv4: { escapeFree: true },
  ipv6: { escapeFree: true, extraHelper: "validateIpv6" },
  ulid: { escapeFree: true },
  base64: { escapeFree: true },
  base64url: { escapeFree: true },
  jwt: { escapeFree: true },
  cuid2: { escapeFree: true },
  nanoid: { escapeFree: true },
  "hex-color": { escapeFree: true },
  mac: { escapeFree: true },
  e164: { escapeFree: true },
};

// Formats statically proven to NEVER contain ", \, control chars (< 0x20), or UTF-16 surrogates
export const ESCAPE_FREE_FORMATS: ReadonlySet<BuiltinFormat> = new Set<BuiltinFormat>(
  (Object.keys(BUILTIN_FORMAT_META) as BuiltinFormat[]).filter(
    (fmt) => BUILTIN_FORMAT_META[fmt].escapeFree,
  ),
);
