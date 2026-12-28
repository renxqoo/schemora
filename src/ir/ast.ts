// Pure immutable IR AST node definitions — zero runtime logic, zero upward dependencies.
import type { BuiltinFormat } from "./format-patterns.ts";

export type ExtraKeysMode = "strip" | "reject" | "passthrough";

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

export interface CheckFn<T = unknown> {
  readonly id: string;
  readonly fn: (value: T, remainingDepth?: number) => boolean;
  /** Internal refinements that validate child schemas inherit the caller's budget. */
  readonly usesDepth?: true;
  readonly message?: string;
  readonly path?: readonly (string | number)[];
}

export type LiteralValue = string | number | boolean | bigint;

export interface ObjectPropDef {
  readonly key: string;
  readonly schema: IRNode;
  readonly optional: boolean;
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

type TemplateConstraints = NumberNode | BigIntNode | Omit<StringNode, "pattern">;

// Boundaries are local to a part, including its flags, captures and backreferences.
export type TemplatePart =
  | string
  | RegExp
  | { readonly expression: RegExp }
  | { readonly base: TemplatePart; readonly constraints: TemplateConstraints }
  | { readonly anyOf: readonly TemplatePart[] }
  | { readonly min: number; readonly max?: number }
  | { readonly format: BuiltinFormat }
  | { readonly parts: readonly TemplatePart[] };

export interface TemplatePattern {
  readonly parts: readonly TemplatePart[];
  readonly source: string;
  readonly flags: "";
  toString(): string;
}

export type StringPattern = RegExp | TemplatePattern;

// ---- Primitives, literals & built-in value types ----

export interface StringNode extends IRNodeBase {
  readonly kind: "string";
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: StringPattern;
  readonly patternName?: "integer" | "number";
  readonly format?: BuiltinFormat;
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

export interface LiteralNode extends IRNodeBase {
  readonly kind: "literal";
  readonly value: LiteralValue;
}

export interface EnumNode extends IRNodeBase {
  readonly kind: "enum";
  readonly values: readonly (string | number)[];
}

// ---- Wrapper & modifier nodes ----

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

// ---- Container & collection nodes ----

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

// ---- Algebraic & conditional combinators ----

export interface UnionNode extends IRNodeBase {
  readonly kind: "union";
  readonly discriminator?: string;
  readonly options: readonly IRNode[];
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

export interface IntersectionNode extends IRNodeBase {
  readonly kind: "intersection";
  readonly left: IRNode;
  readonly right: IRNode;
}

// ---- Refinements, codecs, transforms, recursion & custom predicates ----

export interface RefineNode extends IRNodeBase {
  readonly kind: "refine";
  readonly inner: IRNode;
  readonly check: CheckFn;
}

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
  readonly getter: () => { readonly __ir: IRNode };
}

export interface CustomNode extends IRNodeBase {
  readonly kind: "custom";
  readonly name: string;
  readonly predicate: (value: unknown) => boolean;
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
