export const DRAFT_2020_12_URI = "https://json-schema.org/draft/2020-12/schema";

export interface JsonSchemaOptions {
  readonly side?: "wire" | "domain";
  readonly target?: "draft-2020-12" | "llm-strict";
}

export type JsonSchemaObject = Record<string, unknown>;

export function jsonTarget(target: string): "draft-2020-12" | "llm-strict" {
  if (target === "draft-2020-12" || target === "llm-strict") return target;
  throw new RangeError(`Unsupported JSON Schema target '${target}'`);
}
