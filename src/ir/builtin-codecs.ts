// Declarative metadata registry for all 13 built-in codecs (single source of truth).
import type { JsonSchemaObject } from "../core/json-schema-types.ts";
import type { BuiltinCodecId } from "./ast.ts";

export interface BuiltinCodecMeta {
  /** Uses a custom predicate for its wire schema instead of a standard IR primitive. */
  readonly customWire: boolean;
  /** Diagnostic label attached to string wire patterns for integer/number string codecs. */
  readonly patternName?: "integer" | "number";
  /** TypeScript input type emitted for custom-wire built-ins during AOT codegen. */
  readonly wireTsType?: string;
  /** JSON Schema wire projection for custom-wire built-ins (returns a fresh object). */
  readonly wireJsonSchema?: () => JsonSchemaObject;
}

// Plain object literal (side-effect free) so `schemora/internal/schema` AOT bundles
// completely tree-shake `wireJsonSchema` / `wireTsType` when only `isCustomWireBuiltin`
// or `getBuiltinCodecPatternName` is imported.
export const BUILTIN_CODEC_META: Readonly<Record<BuiltinCodecId, BuiltinCodecMeta>> = {
  isoDateTime: { customWire: false },
  isoDate: { customWire: false },
  numberString: { customWire: false, patternName: "number" },
  intString: { customWire: false, patternName: "integer" },
  bigintString: { customWire: false, patternName: "integer" },
  stringBool: {
    customWire: true,
    wireTsType: "(string | boolean)",
    wireJsonSchema: () => ({ anyOf: [{ type: "boolean" }, { type: "string" }] }),
  },
  jsonString: {
    customWire: true,
    wireTsType: "string",
    wireJsonSchema: () => ({ type: "string" }),
  },
  coerceInt: {
    customWire: true,
    wireTsType: "(number | string)",
    wireJsonSchema: () => ({ anyOf: [{ type: "integer" }, { type: "string" }] }),
  },
  coerceNumber: {
    customWire: true,
    wireTsType: "(number | string)",
    wireJsonSchema: () => ({ anyOf: [{ type: "number" }, { type: "string" }] }),
  },
  coerceBigInt: {
    customWire: true,
    wireTsType: "(bigint | number | string)",
    wireJsonSchema: () => ({ anyOf: [{ type: "integer" }, { type: "string" }] }),
  },
  coerceBoolean: {
    customWire: true,
    wireTsType: "(boolean | string | number)",
    wireJsonSchema: () => ({
      anyOf: [{ type: "boolean" }, { type: "integer", enum: [0, 1] }, { type: "string" }],
    }),
  },
  coerceDate: {
    customWire: true,
    wireTsType: "(Date | string | number)",
    wireJsonSchema: () => ({ anyOf: [{ type: "string" }, { type: "number" }] }),
  },
  coerceString: {
    customWire: true,
    wireTsType: "(string | number | boolean | bigint)",
    wireJsonSchema: () => ({
      anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
    }),
  },
};

export function isCustomWireBuiltin(id: BuiltinCodecId | undefined): boolean {
  return (
    id === "stringBool" ||
    id === "jsonString" ||
    id === "coerceInt" ||
    id === "coerceNumber" ||
    id === "coerceBigInt" ||
    id === "coerceBoolean" ||
    id === "coerceDate" ||
    id === "coerceString"
  );
}

export function getBuiltinCodecPatternName(id: BuiltinCodecId): "integer" | "number" | undefined {
  if (id === "numberString") return "number";
  if (id === "intString" || id === "bigintString") return "integer";
  return undefined;
}

export function getBuiltinCodecMeta(id: BuiltinCodecId): BuiltinCodecMeta {
  return BUILTIN_CODEC_META[id];
}

export function getBuiltinCodecWireJsonSchema(id: BuiltinCodecId): JsonSchemaObject | undefined {
  return BUILTIN_CODEC_META[id].wireJsonSchema?.();
}
