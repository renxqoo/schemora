import { isEncodableNode } from "./ir/walk.ts";
import type {
  AnySchema,
  CertainKeys,
  CompiledSchema,
  EncodableSchema,
  InferIn,
  InferOut,
  IsEncodable,
} from "./ir/nodes.ts";
import {
  refDecode,
  refEncode,
  refIs,
  refParse,
  refStringify,
  refValidateStringify,
} from "./ref/interpreter.ts";
import { toStandardSchema, type StandardJsonSchemaV1 } from "./standard/index.ts";
import { makeStandard } from "./runtime/index.ts";

import {
  selectedMethods,
  type CompileMethod,
  type CompileSchemaOptions,
} from "./ir/compile-methods.ts";
export type { CompileMethod, CompileSchemaOptions };

export type { CompiledSchema } from "./ir/nodes.ts";

type Contract<S extends AnySchema> = CompiledSchema<InferOut<S>, InferIn<S>, IsEncodable<S>>;
type MethodKeys<M extends CompileMethod> =
  | M
  | ("parse" extends M ? "decode" : never)
  | (Extract<M, "decode" | "parse"> extends never ? never : "~standard");

type Selected<S extends AnySchema, M extends readonly CompileMethod[]> = M extends unknown
  ? Pick<Contract<S>, "mode" | "~types" | MethodKeys<CertainKeys<M>>> &
      Partial<Pick<Contract<S>, MethodKeys<M[number]>>>
  : never;
type Plan<S extends AnySchema, O extends CompileSchemaOptions> = O extends unknown
  ? (O extends { readonly methods: infer M extends readonly CompileMethod[] }
      ? Selected<S, M>
      : "methods" extends keyof O
        ? Selected<S, readonly CompileMethod[]>
        : Contract<S>) &
      (O extends { jsonSchema: true }
        ? Pick<Contract<S>, "decode"> & StandardJsonSchemaV1<InferIn<S>, InferOut<S>>
        : unknown)
  : never;

/** Use the same contract for direct calls, the interpreter and generated functions. */
export function compileSchema<S extends AnySchema>(schema: S): Contract<S>;
export function compileSchema<S extends AnySchema, const O extends CompileSchemaOptions>(
  schema: S,
  opts: O,
): Plan<S, O>;
export function compileSchema<S extends AnySchema>(
  schema: S,
  opts?: CompileSchemaOptions,
): Partial<Contract<S>> {
  if (opts?.strictAot)
    throw new Error(
      "AOT required but this call is running in Ref mode. Enable the Schemora build plugin and use a module-level s.compile call.",
    );
  const methods = selectedMethods(opts);
  const is = (value: unknown): value is InferOut<S> => refIs(schema, value);
  const decode = (value: unknown) => refDecode(schema, value);
  const encode = (value: InferOut<S>) => refEncode(schema as S & EncodableSchema, value);
  const stringify = (value: InferOut<S>) => refStringify(schema, value);
  return {
    mode: "ref",
    ...(methods.has("is") ? { is } : {}),
    ...(methods.has("decode")
      ? {
          decode,
          "~standard": opts?.jsonSchema
            ? toStandardSchema(schema, decode)["~standard"]
            : makeStandard<InferIn<S>, InferOut<S>>(decode),
        }
      : {}),
    ...(methods.has("parse") ? { parse: (v: unknown) => refParse(schema, v) } : {}),
    ...(methods.has("encode")
      ? { encode: (isEncodableNode(schema.__ir) ? encode : undefined) as Contract<S>["encode"] }
      : {}),
    ...(methods.has("stringify") ? { stringify } : {}),
    ...(methods.has("validateStringify")
      ? { validateStringify: (v: unknown) => refValidateStringify(schema, v) }
      : {}),
  };
}
