// Pure immutable IR node definitions — zero runtime validation logic, zero upward dependencies.

import type { JsonSchemaOptions, JsonSchemaObject } from "../json-schema/to-json-schema.ts";
import type { Result } from "../ref/result.ts";
import type { StandardProps } from "../runtime/index.ts";
import type { StringPattern } from "./template.ts";
import type { BuiltinFormat } from "./formats.ts";

export type ExtraKeysMode = "strip" | "reject" | "passthrough";

export type StringFormat = BuiltinFormat;

export interface SchemaMeta {
  readonly title?: string;
  readonly description?: string;
  readonly examples?: readonly unknown[];
  readonly deprecated?: boolean;
  readonly id?: string;
}

export interface IRNodeBase {
  readonly meta?: SchemaMeta;
  readonly message?: string;
}

export interface StringOptions {
  readonly min?: number;
  readonly max?: number;
  readonly length?: number;
  readonly pattern?: RegExp;
  readonly format?: StringFormat;
  readonly startsWith?: string;
  readonly endsWith?: string;
  readonly includes?: string;
  readonly message?: string;
}

export interface NumberOptions {
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly int?: boolean;
  readonly safeInt?: boolean;
  readonly finite?: boolean;
  readonly multipleOf?: number;
  readonly message?: string;
}

export interface BigIntOptions {
  readonly min?: bigint;
  readonly max?: bigint;
  readonly message?: string;
}

export interface ArrayOptions {
  readonly min?: number;
  readonly max?: number;
  readonly length?: number;
  readonly unique?: boolean;
  readonly message?: string;
}

export interface CollectionOptions {
  readonly min?: number;
  readonly max?: number;
  readonly message?: string;
}

export interface ObjectOptions {
  readonly extraKeys?: ExtraKeysMode;
  readonly minProps?: number;
  readonly maxProps?: number;
  readonly message?: string;
}

export interface DateOptions {
  readonly min?: Date;
  readonly max?: Date;
  readonly message?: string;
}

export interface BlobOptions {
  readonly minSize?: number;
  readonly maxSize?: number;
  readonly mime?: string | readonly string[];
  readonly message?: string;
}

export type FileOptions = BlobOptions;

export interface BinaryOptions {
  readonly min?: number;
  readonly max?: number;
  readonly length?: number;
  readonly message?: string;
}

export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface CheckFn<T = unknown> {
  readonly id: string;
  readonly fn: (value: T, remainingDepth?: number) => boolean;
  /** Internal refinements that validate child schemas inherit the caller's budget. */
  readonly usesDepth?: true;
  readonly message?: string;
  readonly path?: readonly (string | number)[];
}

export interface StringNode extends IRNodeBase {
  readonly kind: "string";
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: StringPattern;
  readonly patternName?: "integer" | "number";
  readonly format?: StringFormat;
  readonly startsWith?: string;
  readonly endsWith?: string;
  readonly includes?: string;
}

export interface NumberNode extends IRNodeBase {
  readonly kind: "number";
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly int: boolean;
  readonly safeInt: boolean;
  readonly finite: boolean;
  readonly multipleOf?: number;
}

export interface BooleanNode extends IRNodeBase {
  readonly kind: "boolean";
}

export interface BigIntNode extends IRNodeBase {
  readonly kind: "bigint";
  readonly min?: bigint;
  readonly max?: bigint;
}

export interface NullNode extends IRNodeBase {
  readonly kind: "null";
}

export interface UndefinedNode extends IRNodeBase {
  readonly kind: "undefined";
}

export interface UnknownNode extends IRNodeBase {
  readonly kind: "unknown";
}

export interface NeverNode extends IRNodeBase {
  readonly kind: "never";
}

export type LiteralValue = string | number | boolean | bigint;

export interface LiteralNode extends IRNodeBase {
  readonly kind: "literal";
  readonly value: LiteralValue;
}

export interface EnumNode extends IRNodeBase {
  readonly kind: "enum";
  readonly values: readonly (string | number)[];
}

export interface OptionalPropNode extends IRNodeBase {
  readonly kind: "optional";
  readonly inner: IRNode;
}

export interface NullableNode extends IRNodeBase {
  readonly kind: "nullable";
  readonly inner: IRNode;
}

export interface UndefinableNode extends IRNodeBase {
  readonly kind: "undefinable";
  readonly inner: IRNode;
}

export interface DefaultNode extends IRNodeBase {
  readonly kind: "default";
  readonly inner: IRNode;
  readonly defaultValue: unknown;
  readonly isFactory: boolean;
}

export interface CatchNode extends IRNodeBase {
  readonly kind: "catch";
  readonly inner: IRNode;
  readonly fallbackValue: unknown;
  readonly isFactory: boolean;
}

export interface ReadonlyNode extends IRNodeBase {
  readonly kind: "readonly";
  readonly inner: IRNode;
}

export interface ObjectPropDef {
  readonly key: string;
  readonly schema: IRNode;
  readonly optional: boolean;
}

export interface ObjectNode extends IRNodeBase {
  readonly kind: "object";
  readonly props: readonly ObjectPropDef[];
  readonly extraKeys: ExtraKeysMode;
  readonly explicitExtraKeys?: boolean;
  readonly minProps?: number;
  readonly maxProps?: number;
}

export interface ArrayNode extends IRNodeBase {
  readonly kind: "array";
  readonly item: IRNode;
  readonly min?: number;
  readonly max?: number;
  readonly unique: boolean;
}

export interface TupleNode extends IRNodeBase {
  readonly kind: "tuple";
  readonly items: readonly IRNode[];
  readonly rest?: IRNode;
}

export interface RecordNode extends IRNodeBase {
  readonly kind: "record";
  readonly key: IRNode;
  readonly value: IRNode;
  readonly minProps?: number;
  readonly maxProps?: number;
  readonly plainObject?: true;
}

export interface MapNode extends IRNodeBase {
  readonly kind: "map";
  readonly key: IRNode;
  readonly value: IRNode;
  readonly min?: number;
  readonly max?: number;
}

export interface SetNode extends IRNodeBase {
  readonly kind: "set";
  readonly item: IRNode;
  readonly min?: number;
  readonly max?: number;
}

export interface InstanceOfNode extends IRNodeBase {
  readonly kind: "instanceof";
  readonly name: string;
  readonly ctor: abstract new (...args: never[]) => unknown;
}

export interface UnionNode extends IRNodeBase {
  readonly kind: "union";
  readonly discriminator?: string;
  readonly options: readonly IRNode[];
}

export interface IntersectionNode extends IRNodeBase {
  readonly kind: "intersection";
  readonly left: IRNode;
  readonly right: IRNode;
}

export interface RefineNode extends IRNodeBase {
  readonly kind: "refine";
  readonly inner: IRNode;
  readonly check: CheckFn;
}

export type BuiltinCodecId =
  | "isoDateTime"
  | "isoDate"
  | "numberString"
  | "intString"
  | "bigintString"
  | "stringBool"
  | "jsonString"
  | "coerceInt"
  | "coerceNumber"
  | "coerceBigInt"
  | "coerceBoolean"
  | "coerceDate"
  | "coerceString";

export type BuiltinTransformId = "trim" | "toLowerCase" | "toUpperCase";

export interface CodecNode extends IRNodeBase {
  readonly kind: "codec";
  readonly name: string;
  readonly builtin?: BuiltinCodecId;
  readonly wire: IRNode;
  readonly domain: IRNode;
  readonly decode: (wire: unknown) => unknown;
  readonly encode: (domain: unknown) => unknown;
  readonly stringifyWireDirect?: (domain: unknown) => string;
}

export interface TransformNode extends IRNodeBase {
  readonly kind: "transform";
  readonly name: string;
  readonly builtin?: BuiltinTransformId;
  readonly output: IRNode;
  readonly inner: IRNode;
  readonly fn: (value: unknown) => unknown;
}

export interface LazyNode extends IRNodeBase {
  readonly kind: "lazy";
  readonly id: string;
  readonly getter: () => AnySchema;
}

export interface CustomNode extends IRNodeBase {
  readonly kind: "custom";
  readonly name: string;
  readonly predicate: (value: unknown) => boolean;
}

export interface DateNode extends IRNodeBase {
  readonly kind: "date";
  readonly min?: number;
  readonly max?: number;
}

export interface BlobNode extends IRNodeBase {
  readonly kind: "blob";
  readonly file: boolean;
  readonly minSize?: number;
  readonly maxSize?: number;
  readonly mime?: readonly string[];
}

export interface Uint8ArrayNode extends IRNodeBase {
  readonly kind: "uint8array";
  readonly min?: number;
  readonly max?: number;
}

export interface SymbolNode extends IRNodeBase {
  readonly kind: "symbol";
}

export interface XorNode extends IRNodeBase {
  readonly kind: "xor";
  readonly options: readonly IRNode[];
}

export interface ConditionalNode extends IRNodeBase {
  readonly kind: "conditional";
  readonly condition: IRNode;
  readonly thenBranch?: IRNode;
  readonly elseBranch?: IRNode;
}

export type IRNode =
  | StringNode
  | NumberNode
  | BooleanNode
  | BigIntNode
  | DateNode
  | BlobNode
  | Uint8ArrayNode
  | SymbolNode
  | NullNode
  | UndefinedNode
  | UnknownNode
  | NeverNode
  | LiteralNode
  | EnumNode
  | OptionalPropNode
  | NullableNode
  | UndefinableNode
  | DefaultNode
  | CatchNode
  | ReadonlyNode
  | ObjectNode
  | ArrayNode
  | TupleNode
  | RecordNode
  | MapNode
  | SetNode
  | InstanceOfNode
  | UnionNode
  | XorNode
  | ConditionalNode
  | IntersectionNode
  | RefineNode
  | CodecNode
  | TransformNode
  | LazyNode
  | CustomNode;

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

export interface RefineOptions {
  readonly id?: string;
  readonly message?: string;
  readonly path?: readonly (string | number)[];
}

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
