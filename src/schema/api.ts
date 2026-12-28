import { COMPILE_METHODS } from "../ir/compile-methods.ts";
import { withCodecs } from "../codecs/core.ts";
import { compileSchema } from "../compile-api.ts";
import { createSchemaBuilders } from "../ir/builders.ts";
import { toJsonSchema } from "../json-schema/to-json-schema.ts";

import type { AnySchema, CompiledSchema } from "../ir/nodes.ts";
import type { JsonSchemaObject, JsonSchemaOptions } from "../json-schema/to-json-schema.ts";

interface RuntimeCacheEntry {
  compiled?: CompiledSchema<unknown, unknown, boolean>;
  toJsonSchema?: (options?: JsonSchemaOptions) => JsonSchemaObject;
}

// Lazily bind once per schema. Destructured methods keep their receiver and
// recursive definitions need not be resolved while the schema is constructed.
function createRuntimeBase(): object {
  const proto = Object.create(Object.prototype) as object;
  Object.defineProperty(proto, "mode", { value: "ref" });
  const cache = new WeakMap<AnySchema, RuntimeCacheEntry>();
  const getEntry = (schema: AnySchema): RuntimeCacheEntry => {
    let entry = cache.get(schema);
    if (entry === undefined) {
      entry = {};
      cache.set(schema, entry);
    }
    return entry;
  };
  const keys = [...COMPILE_METHODS, "~standard"] as const;
  for (const key of keys) {
    Object.defineProperty(proto, key, {
      get(this: AnySchema) {
        const entry = getEntry(this);
        entry.compiled ??= compileSchema(this);
        return entry.compiled[key];
      },
    });
  }
  Object.defineProperty(proto, "toJsonSchema", {
    get(this: AnySchema) {
      const entry = getEntry(this);
      entry.toJsonSchema ??= (options?: JsonSchemaOptions) => toJsonSchema(this, options);
      return entry.toJsonSchema;
    },
  });
  return Object.freeze(proto);
}

const builders = createSchemaBuilders(createRuntimeBase());
export const s = { ...withCodecs(builders), compile: compileSchema } as const;
