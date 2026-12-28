import type { JsonSchemaObject, JsonSchemaOptions } from "../core/json-schema-types.ts";
import type { Result } from "../core/result.ts";
import type { StandardProps } from "../core/standard.ts";
import type { IRNode, ObjectNode } from "./ast.ts";
import type { ArrayOptions, ObjectOptions, RefineOptions, SchemaMeta } from "./options.ts";

// Structural phantom type carrier (erased at runtime, cross-bundle safe)
export type Branded<T, B extends string | symbol> = T & { readonly "~brand": B };

export interface SchemaTypes<
  Out,
  In = Out,
  Encodable extends boolean = true,
  Optional extends boolean = false,
  Defaulted extends boolean = false,
> {
  readonly out: Out;
  readonly in: In;
  readonly encodable: Encodable;
  readonly optional: Optional;
  readonly defaulted: Defaulted;
}

export type Simplify<T> = { [K in keyof T]: T[K] } & {};

export interface AnySchema {
  readonly __ir: IRNode;
  readonly "~types"?: SchemaTypes<unknown, unknown, boolean, boolean, boolean>;
}

export interface EncodableSchema extends AnySchema {
  readonly "~types"?: SchemaTypes<unknown, unknown, true, boolean, boolean>;
}

export interface StringOutputSchema extends AnySchema {
  readonly "~types"?: SchemaTypes<string, string, boolean, boolean, boolean>;
}

export type InferOut<S> = S extends { readonly "~types"?: { readonly out: infer O } }
  ? O
  : S extends { readonly "~standard": { readonly types?: { readonly output: infer O } } }
    ? O
    : never;

export type InferIn<S> = S extends { readonly "~types"?: { readonly in: infer I } }
  ? I
  : S extends { readonly "~standard": { readonly types?: { readonly input: infer I } } }
    ? I
    : never;

export type IsEncodable<S> = S extends { readonly "~types"?: { readonly encodable: infer E } }
  ? E extends boolean
    ? E
    : false
  : false;

export type IsOptional<S> = S extends { readonly "~types"?: { readonly optional: infer O } }
  ? O extends boolean
    ? O
    : false
  : false;

export type ObjectShape = Record<string, AnySchema>;

type OptionalKeysOf<Shape extends ObjectShape, Side extends "in" | "out"> = {
  [K in keyof Shape]: IsOptional<Shape[K]> extends true
    ? Side extends "out"
      ? Shape[K] extends { readonly "~types"?: { readonly defaulted: true } }
        ? never
        : K
      : K
    : never;
}[keyof Shape];

export type ObjectOut<Shape extends ObjectShape> = Simplify<
  { [K in Exclude<keyof Shape, OptionalKeysOf<Shape, "out">>]: InferOut<Shape[K]> } & {
    [K in OptionalKeysOf<Shape, "out">]?: InferOut<Shape[K]>;
  }
>;

export type ObjectIn<Shape extends ObjectShape> = Simplify<
  { [K in Exclude<keyof Shape, OptionalKeysOf<Shape, "in">>]: InferIn<Shape[K]> } & {
    [K in OptionalKeysOf<Shape, "in">]?: InferIn<Shape[K]>;
  }
>;

export type ShapeEncodable<Shape extends ObjectShape> = false extends {
  [K in keyof Shape]: IsEncodable<Shape[K]>;
}[keyof Shape]
  ? false
  : true;

/** A single method contract for schemas, interpreted plans and generated modules. */
export interface CompiledSchema<Out, In = Out, Encodable extends boolean = true> {
  /** The implementation actually executing these methods. */
  readonly mode: "ref" | "aot";
  readonly "~types"?: SchemaTypes<Out, In, Encodable, boolean, boolean>;
  readonly is: (value: unknown) => value is Out;
  readonly decode: (value: unknown) => Result<Out>;
  readonly parse: (value: unknown) => Out;
  readonly encode: Encodable extends true ? (value: Out) => Result<In> : undefined;
  /** Fast serialization for trusted domain values. */
  readonly stringify: (value: Out) => string;
  /** Check untrusted domain values before serialization. */
  readonly validateStringify: (value: unknown) => Result<string>;
  readonly "~standard": StandardProps<In, Out>;
}

export interface Schema<
  Out,
  In = Out,
  Encodable extends boolean = true,
  Optional extends boolean = false,
  Defaulted extends boolean = false,
  PatchIn = In,
>
  extends AnySchema, CompiledSchema<Out, In, Encodable> {
  readonly __ir: IRNode;
  readonly "~types"?: SchemaTypes<Out, In, Encodable, Optional, Defaulted> & {
    readonly patchIn: PatchIn;
  };

  // ---- Fluent suffix modifiers (pure immutable IR transforms) ----
  optional(): Schema<Out, In, Encodable, true, Defaulted, PatchIn>;
  nullable(): Schema<Out | null, In | null, Encodable, false>;
  undefinable(): Schema<Out | undefined, In | undefined, Encodable, false>;
  nullish(): Schema<Out | null | undefined, In | null | undefined, Encodable, false>;
  default(
    defaultValue: Out | (() => Out),
  ): Schema<Out, In | undefined, Encodable, true, true, PatchIn>;
  catch(fallbackValue: Out | (() => Out)): Schema<Out, unknown, Encodable, false>;
  readonly(): Schema<Readonly<Out>, In, Encodable, Optional, Defaulted, PatchIn>;
  brand<const B extends string | symbol>(
    tag?: B,
  ): Schema<Branded<Out, B>, In, Encodable, Optional, Defaulted, PatchIn>;
  array(opts?: ArrayOptions): Schema<Out[], In[], Encodable, false>;

  // ---- First-class AI / Review metadata ----
  describe(description: string): Schema<Out, In, Encodable, Optional, Defaulted, PatchIn>;
  meta(meta: SchemaMeta): Schema<Out, In, Encodable, Optional, Defaulted, PatchIn>;

  // ---- Refinements, transforms & algebraic combinators ----
  refine(
    fn: (value: Out) => boolean,
    optsOrMessage?: string | RefineOptions,
  ): Schema<Out, In, Encodable, Optional, Defaulted, PatchIn>;
  /** Convert the decoded input, then validate the result with the output schema. */
  transform<Next extends AnySchema>(
    output: Next,
    fn: (value: Out) => InferIn<Next>,
    name?: string,
  ): Schema<InferOut<Next>, In, false, Optional, Defaulted, PatchIn>;
  or<Other extends AnySchema>(
    other: Other,
  ): Schema<
    Out | InferOut<Other>,
    In | InferIn<Other>,
    false extends Encodable | IsEncodable<Other> ? false : true,
    false
  >;
  and<Other extends AnySchema>(
    other: Other,
  ): Schema<
    Out & InferOut<Other>,
    In & InferIn<Other>,
    Encodable extends false ? false : IsEncodable<Other>,
    false
  >;

  // ---- String-only fluent transforms (type-safe via `this` constraint) ----
  trim(
    this: [Out] extends [string] ? this : never,
  ): Schema<string, In, false, Optional, Defaulted, PatchIn>;
  toLowerCase(
    this: [Out] extends [string] ? this : never,
  ): Schema<string, In, false, Optional, Defaulted, PatchIn>;
  toUpperCase(
    this: [Out] extends [string] ? this : never,
  ): Schema<string, In, false, Optional, Defaulted, PatchIn>;

  readonly toJsonSchema: (opts?: JsonSchemaOptions) => JsonSchemaObject;
}

type Override<Left extends ObjectShape, Right extends ObjectShape> = Omit<Left, keyof Right> &
  Right;

// Only partial() removes property defaults. Preserve explicit undefined
// from the underlying schema, including through transparent wrappers.
type PatchInput<T> = T extends { readonly "~types"?: { readonly patchIn: infer W } }
  ? W
  : InferIn<T>;

type OptionalShape<T extends ObjectShape, StripDefaults extends boolean = false> = {
  [K in keyof T]: Schema<
    InferOut<T[K]>,
    StripDefaults extends true ? PatchInput<T[K]> : InferIn<T[K]>,
    IsEncodable<T[K]>,
    true,
    false,
    PatchInput<T[K]>
  >;
};

// Only singleton tuple positions guarantee a particular method or field.
type Single<T, All = T> = T extends unknown ? ([All] extends [T] ? T : never) : never;

export type CertainKeys<T extends readonly string[]> = number extends T["length"]
  ? never
  : { [I in keyof T]: Single<T[I]> }[number] & T[number];

type SelectShape<
  Shape extends ObjectShape,
  K extends readonly (keyof Shape & string)[],
  Keep extends boolean,
> = K extends unknown
  ? ObjectSchema<
      Pick<Shape, Keep extends true ? CertainKeys<K> : Exclude<keyof Shape, K[number]>> &
        OptionalShape<Pick<Shape, Exclude<K[number], CertainKeys<K>>>>
    >
  : never;

/** Removing the last transform restores encode. */
export interface ObjectSchema<Shape extends ObjectShape> extends Schema<
  ObjectOut<Shape>,
  ObjectIn<Shape>,
  ShapeEncodable<Shape>
> {
  readonly __ir: ObjectNode;
  readonly "~shape"?: Shape;
  describe(description: string): ObjectSchema<Shape>;
  meta(meta: SchemaMeta): ObjectSchema<Shape>;
  strict(): ObjectSchema<Shape>;
  passthrough(): ObjectSchema<Shape>;
  strip(): ObjectSchema<Shape>;
  pick<const Keys extends readonly (keyof Shape & string)[]>(
    keys: Keys,
    opts?: ObjectOptions,
  ): SelectShape<Shape, Keys, true>;
  omit<const Keys extends readonly (keyof Shape & string)[]>(
    keys: Keys,
    opts?: ObjectOptions,
  ): SelectShape<Shape, Keys, false>;
  partial(opts?: ObjectOptions): ObjectSchema<OptionalShape<Shape, true>>;
  extend<Extra extends ObjectShape>(
    shape: Extra,
    opts?: ObjectOptions,
  ): ObjectSchema<Override<Shape, Extra>>;
  merge<Other extends ObjectShape>(
    other: ObjectSchema<Other>,
    opts?: ObjectOptions,
  ): ObjectSchema<Override<Shape, Other>>;
}
