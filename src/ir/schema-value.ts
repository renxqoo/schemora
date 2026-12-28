import type { AnySchema } from "./schema-types.ts";

export function isSchemaValue(val: unknown): val is AnySchema {
  return (
    typeof val === "object" &&
    val !== null &&
    "__ir" in val &&
    typeof val.__ir === "object" &&
    val.__ir !== null &&
    "kind" in val.__ir &&
    typeof val.__ir.kind === "string"
  );
}
