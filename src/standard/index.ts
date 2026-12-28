import { jsonTarget, type JsonSchemaObject } from "../core/json-schema-types.ts";
import type { Result } from "../core/result.ts";
import {
  makeStandard,
  type StandardIssue,
  type StandardProps,
  type StandardResult,
} from "../core/standard.ts";
import type { AnySchema, InferIn, InferOut } from "../ir/schema-types.ts";
import { toJsonSchema } from "../ir/to-json-schema.ts";
import { refDecode } from "../ref/index.ts";

export type { StandardIssue, StandardProps, StandardResult };

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardProps<Input, Output, boolean>;
}

export interface StandardJsonSchemaV1<Input = unknown, Output = Input> extends StandardSchemaV1<
  Input,
  Output
> {
  readonly "~standard": StandardProps<Input, Output> & {
    readonly jsonSchema: {
      readonly input: (options: { readonly target: string }) => JsonSchemaObject;
      readonly output: (options: { readonly target: string }) => JsonSchemaObject;
    };
  };
}

export function toStandardSchema<S extends AnySchema>(
  schema: S,
  compiledDecode?: (value: unknown) => Result<InferOut<S>>,
): StandardJsonSchemaV1<InferIn<S>, InferOut<S>> {
  const decodeFn = compiledDecode ?? ((v: unknown) => refDecode(schema, v));
  return {
    "~standard": {
      ...makeStandard<InferIn<S>, InferOut<S>>(decodeFn),
      jsonSchema: {
        input: (opts) => toJsonSchema(schema, { side: "wire", target: jsonTarget(opts.target) }),
        output: (opts) => toJsonSchema(schema, { side: "domain", target: jsonTarget(opts.target) }),
      },
    },
  };
}
