// Single source of truth for built-in codec classification, diagnostic labels, and wire projections.
import type { JsonSchemaObject } from "../core/json-schema-types.ts";
import type { BuiltinCodecId } from "./ast.ts";

export interface BuiltinCodecProjection {
  /** TypeScript input type emitted for custom-wire built-ins during AOT codegen. */
  readonly wireTsType?: string;
  /** JSON Schema wire projection for custom-wire built-ins (returns a fresh object). */
  readonly wireJsonSchema?: () => JsonSchemaObject;
}

// Plain object literal (side-effect free) so `schemora/internal/schema` AOT bundles
// completely tree-shake `wireJsonSchema` / `wireTsType` when only `isCustomWireBuiltin`
// or `getBuiltinCodecPatternName` is imported.
export const BUILTIN_CODEC_PROJECTIONS: Readonly<Record<BuiltinCodecId, BuiltinCodecProjection>> = {
  isoDateTime: {},
  isoDate: {},
  numberString: {},
  intString: {},
  bigintString: {},
  stringBool: {
    wireTsType: "(string | boolean)",
    wireJsonSchema: () => ({ anyOf: [{ type: "boolean" }, { type: "string" }] }),
  },
  jsonString: {
    wireTsType: "string",
    wireJsonSchema: () => ({ type: "string" }),
  },
  coerceInt: {
    wireTsType: "(number | string)",
    wireJsonSchema: () => ({ anyOf: [{ type: "integer" }, { type: "string" }] }),
  },
  coerceNumber: {
    wireTsType: "(number | string)",
    wireJsonSchema: () => ({ anyOf: [{ type: "number" }, { type: "string" }] }),
  },
  coerceBigInt: {
    wireTsType: "(bigint | number | string)",
    wireJsonSchema: () => ({ anyOf: [{ type: "integer" }, { type: "string" }] }),
  },
  coerceBoolean: {
    wireTsType: "(boolean | string | number)",
    wireJsonSchema: () => ({
      anyOf: [{ type: "boolean" }, { type: "integer", enum: [0, 1] }, { type: "string" }],
    }),
  },
  coerceDate: {
    wireTsType: "(Date | string | number)",
    wireJsonSchema: () => ({ anyOf: [{ type: "string" }, { type: "number" }] }),
  },
  coerceString: {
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

export function getBuiltinCodecWireJsonSchema(id: BuiltinCodecId): JsonSchemaObject | undefined {
  return BUILTIN_CODEC_PROJECTIONS[id].wireJsonSchema?.();
}
