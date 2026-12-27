import { COMPILE_METHODS } from "../ir/compile-methods.ts";
import { withCodecs } from "../codecs/core.ts";
import { compileSchema } from "../compile-api.ts";
import { createSchemaBuilders } from "../ir/builders.ts";
import { toJsonSchema } from "../json-schema/to-json-schema.ts";

import type { AnySchema, CompiledSchema } from "../ir/nodes.ts";
import type { JsonSchemaOptions } from "../json-schema/to-json-schema.ts";

// Lazily bind once per schema. Destructured methods keep their receiver and
// recursive definitions need not be resolved while the schema is constructed.
function executable(parent: object): object {
  const proto = Object.create(parent) as object;
  Object.defineProperty(proto, "mode", { value: "ref" });
  const cache = new WeakMap<AnySchema, CompiledSchema<unknown, unknown, boolean>>();
  const keys = [...COMPILE_METHODS, "~standard"] as const;
  for (const key of keys) {
    Object.defineProperty(proto, key, {
      get(this: AnySchema) {
        let methods = cache.get(this);
        if (methods === undefined) {
          methods = compileSchema(this);
          cache.set(this, methods);
        }
        return methods[key];
      },
    });
  }
  Object.defineProperty(proto, "toJsonSchema", {
    get(this: AnySchema) {
      return (options?: JsonSchemaOptions) => toJsonSchema(this, options);
    },
  });
  return Object.freeze(proto);
}
const builders = createSchemaBuilders(executable);
export const s = { ...withCodecs(builders), compile: compileSchema } as const;
