import { getBuiltinCodecPatternName } from "./builtin-codecs.ts";
import { unionDiscriminator } from "./discriminator.ts";
import type { BuiltinFormat } from "./format-patterns.ts";
import { normalizeMimeList } from "./mime.ts";
import { arrayNode, objectNode, objectProps } from "./object-ops.ts";
import {
  createSchemaProtoSet,
  protoSetOf,
  PURE_SCHEMA_PROTOS,
  STRING_OUTPUT,
  wrapObjectWithProtos,
  wrapWithProtos,
  type SchemaProtoSet,
} from "./proto.ts";
import { isolatePattern } from "./regex.ts";
import { isSchemaValue } from "./schema-value.ts";
import { templatePart, templatePattern } from "./template-build.ts";
import type {
  AnySchema,
  ArrayOptions,
  BigIntNode,
  BigIntOptions,
  BinaryOptions,
  BlobNode,
  BlobOptions,
  BuiltinCodecId,
  CheckFn,
  CodecNode,
  CollectionOptions,
  ConditionalNode,
  CustomNode,
  DateNode,
  DateOptions,
  EnumNode,
  FileOptions,
  IRNode,
  InferIn,
  InferOut,
  InstanceOfNode,
  IntersectionNode,
  IsEncodable,
  JsonValue,
  LazyNode,
  LiteralNode,
  LiteralValue,
  MapNode,
  NumberNode,
  NumberOptions,
  ObjectIn,
  ObjectOptions,
  ObjectOut,
  ObjectSchema,
  ObjectShape,
  RecordNode,
  RecordOptions,
  RefineOptions,
  Schema,
  SchemaTypes,
  SetNode,
  ShapeEncodable,
  StringNode,
  StringOptions,
  StringOutputSchema,
  SymbolNode,
  TupleNode,
  Uint8ArrayNode,
  UnionNode,
  XorNode,
} from "./nodes.ts";

export type { ObjectShape, RefineOptions };

export type TemplateLiteralPart = string | number | boolean | AnySchema;

type TemplateAtom = string | number | boolean | bigint | null | undefined;

type TemplatePartStr<P> = P extends string | number | boolean
  ? `${P}`
  : P extends { readonly "~types"?: { readonly out: infer O } }
    ? O extends TemplateAtom
      ? `${O}`
      : string
    : string;

export type TemplateLiteralOut<
  Parts extends readonly TemplateLiteralPart[],
  Acc extends string = "",
> = Parts extends readonly [
  infer Head extends TemplateLiteralPart,
  ...infer Tail extends readonly TemplateLiteralPart[],
]
  ? TemplatePartStr<Head> extends infer H extends string
    ? TemplateLiteralOut<Tail, `${Acc}${H}`>
    : string
  : Acc;

type TupleOut<Items extends readonly AnySchema[]> = {
  [K in keyof Items]: InferOut<Items[K]>;
};

type TupleIn<Items extends readonly AnySchema[]> = {
  [K in keyof Items]: InferIn<Items[K]>;
};

type TupleEncodable<Items extends readonly AnySchema[]> = false extends {
  [K in keyof Items]: IsEncodable<Items[K]>;
}[number]
  ? false
  : true;

let autoStepSeq = 0;

function makeBlobNode(file: boolean, opts?: BlobOptions): BlobNode {
  if (
    (opts?.minSize !== undefined && Number.isNaN(opts.minSize)) ||
    (opts?.maxSize !== undefined && Number.isNaN(opts.maxSize))
  ) {
    throw new RangeError("Invalid size bound");
  }
  const mime = opts?.mime !== undefined ? normalizeMimeList(opts.mime) : undefined;
  return {
    kind: "blob",
    file,
    ...(opts?.minSize !== undefined ? { minSize: opts.minSize } : {}),
    ...(opts?.maxSize !== undefined ? { maxSize: opts.maxSize } : {}),
    ...(mime !== undefined ? { mime } : {}),
    ...(opts?.message !== undefined ? { message: opts.message } : {}),
  };
}

// Keep the public refine callback unary. Only schema applicators need the
// remaining recursive depth when they invoke another validator.
export function refineWithDepth<Out, In, E extends boolean>(
  schema: Schema<Out, In, E>,
  predicate: (value: Out, remaining: number) => boolean,
  opts: { id: string },
): Schema<Out, In, E> {
  const check: CheckFn = {
    id: opts.id,
    usesDepth: true,
    fn: (value, remaining) => predicate(value as Out, remaining!),
  };
  return wrapWithProtos({ kind: "refine", inner: schema.__ir, check }, protoSetOf(schema));
}

function createLazySchema<Out, In = Out, Encodable extends boolean = true>(
  id: string,
  getter: () => AnySchema,
  protos: SchemaProtoSet = PURE_SCHEMA_PROTOS,
): Schema<Out, In, Encodable> {
  let cached: AnySchema | undefined;
  const node: LazyNode = {
    kind: "lazy",
    id,
    getter: () => {
      if (cached === undefined) cached = getter();
      return cached;
    },
  };
  return wrapWithProtos<Out, In, Encodable>(node, protos);
}

type BranchInput = AnySchema | ObjectShape;
type ResolveBranchOut<B> = B extends AnySchema
  ? InferOut<B>
  : B extends ObjectShape
    ? ObjectOut<B>
    : never;
type ResolveBranchIn<B> = B extends AnySchema
  ? InferIn<B>
  : B extends ObjectShape
    ? ObjectIn<B>
    : never;
type ResolveBranchEnc<B> = B extends AnySchema
  ? IsEncodable<B>
  : B extends ObjectShape
    ? ShapeEncodable<B>
    : false;

function toBranchIr(input: BranchInput, isCondition: boolean): IRNode {
  if (isSchemaValue(input)) return input.__ir;
  return objectNode(objectProps(input), isCondition ? { extraKeys: "passthrough" } : undefined);
}

type SparseRecord<K extends string, V> = string extends K ? Record<K, V> : Partial<Record<K, V>>;

export interface CodecSpec<Wire extends AnySchema, Domain extends AnySchema> {
  readonly name: string;
  readonly wire: Wire;
  readonly domain: Domain;
  readonly decode: (wire: InferOut<Wire>) => InferIn<Domain>;
  readonly encode: (domain: InferIn<Domain>) => InferOut<Wire>;
  readonly stringifyWireDirect?: (domain: InferOut<Domain>) => string;
}

/** Internal helper used exclusively by `src/codecs/core.ts` to build compiler-intrinsic codecs. */
export function buildBuiltinCodec<Wire extends AnySchema, Domain extends AnySchema>(
  spec: CodecSpec<Wire, Domain>,
  builtin: BuiltinCodecId,
): Schema<
  InferOut<Domain>,
  InferIn<Wire>,
  false extends IsEncodable<Wire> | IsEncodable<Domain> ? false : true
> {
  const patternName = getBuiltinCodecPatternName(builtin);
  // A built-in's options describe a single field. Apply its message
  // to malformed wire values too. jsonString wraps a separate user schema.
  const message = builtin !== "jsonString" ? spec.domain.__ir.message : undefined;
  const wire = spec.wire.__ir;
  const node: CodecNode = {
    kind: "codec",
    name: spec.name,
    builtin,
    ...(message !== undefined ? { message } : {}),
    wire:
      wire.kind === "string" && patternName !== undefined
        ? Object.freeze({
            ...wire,
            patternName,
            ...(message !== undefined ? { message } : {}),
          })
        : message === undefined
          ? wire
          : Object.freeze({ ...wire, message }),
    domain: spec.domain.__ir,
    decode: spec.decode as (w: unknown) => unknown,
    encode: spec.encode as (d: unknown) => unknown,
    ...(spec.stringifyWireDirect !== undefined
      ? { stringifyWireDirect: spec.stringifyWireDirect as (d: unknown) => string }
      : {}),
  };
  return wrapWithProtos(node, protoSetOf(spec.wire));
}

export function createSchemaBuilders(runtimeBase?: object) {
  const protos = runtimeBase === undefined ? PURE_SCHEMA_PROTOS : createSchemaProtoSet(runtimeBase);
  const wrap = <Out, In = Out, Encodable extends boolean = true, Optional extends boolean = false>(
    ir: IRNode,
  ): Schema<Out, In, Encodable, Optional> => wrapWithProtos(ir, protos);

  function string(this: void, opts?: StringOptions): Schema<string> {
    const min = opts?.length !== undefined ? opts.length : opts?.min;
    const max = opts?.length !== undefined ? opts.length : opts?.max;
    const pattern = opts?.pattern === undefined ? undefined : isolatePattern(opts.pattern);
    const node: StringNode = {
      kind: "string",
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(opts?.format !== undefined ? { format: opts.format } : {}),
      ...(opts?.startsWith !== undefined ? { startsWith: opts.startsWith } : {}),
      ...(opts?.endsWith !== undefined ? { endsWith: opts.endsWith } : {}),
      ...(opts?.includes !== undefined ? { includes: opts.includes } : {}),
      ...(opts?.message !== undefined ? { message: opts.message } : {}),
    };
    return wrap<string>(node);
  }

  function number(this: void, opts?: NumberOptions): Schema<number> {
    for (const key of ["min", "max", "exclusiveMin", "exclusiveMax"] as const)
      if (Number.isNaN(opts?.[key])) throw new RangeError("Invalid numeric bound: " + key);
    const node: NumberNode = {
      kind: "number",
      ...(opts?.min !== undefined ? { min: opts.min } : {}),
      ...(opts?.max !== undefined ? { max: opts.max } : {}),
      ...(opts?.exclusiveMin !== undefined ? { exclusiveMin: opts.exclusiveMin } : {}),
      ...(opts?.exclusiveMax !== undefined ? { exclusiveMax: opts.exclusiveMax } : {}),
      int: opts?.int === true || opts?.safeInt === true,
      safeInt: opts?.safeInt === true,
      finite: opts?.finite !== false,
      ...(opts?.multipleOf !== undefined ? { multipleOf: opts.multipleOf } : {}),
      ...(opts?.message !== undefined ? { message: opts.message } : {}),
    };
    return wrap<number>(node);
  }

  const fmt = (format: BuiltinFormat) =>
    function (this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return string({ ...opts, format });
    };

  const numPreset = <K extends keyof NumberOptions>(preset: Required<Pick<NumberOptions, K>>) =>
    function (this: void, opts?: Omit<NumberOptions, K>): Schema<number> {
      return number({ ...opts, ...preset });
    };

  function tuple<const Items extends readonly AnySchema[]>(
    items: Items,
  ): Schema<TupleOut<Items>, TupleIn<Items>, TupleEncodable<Items>>;
  function tuple<const Items extends readonly AnySchema[], Rest extends AnySchema>(
    items: Items,
    rest: Rest,
  ): Schema<
    [...TupleOut<Items>, ...InferOut<Rest>[]],
    [...TupleIn<Items>, ...InferIn<Rest>[]],
    TupleEncodable<Items> extends false ? false : IsEncodable<Rest>
  >;
  function tuple(items: readonly AnySchema[], rest?: AnySchema): AnySchema {
    const node: TupleNode = {
      kind: "tuple",
      items: Object.freeze(items.map((it) => it.__ir)),
      ...(rest !== undefined ? { rest: rest.__ir } : {}),
    };
    return wrap(node);
  }

  function when<Cond extends BranchInput, Then extends BranchInput, Else extends BranchInput>(
    condition: Cond,
    branches: { readonly then: Then; readonly else: Else },
  ): Schema<
    ResolveBranchOut<Then> | ResolveBranchOut<Else>,
    ResolveBranchIn<Then> | ResolveBranchIn<Else>,
    false extends ResolveBranchEnc<Then> | ResolveBranchEnc<Else> ? false : true
  >;
  function when<Cond extends BranchInput, Then extends BranchInput>(
    condition: Cond,
    branches: { readonly then: Then; readonly else?: undefined },
  ): Schema<unknown, unknown, false extends ResolveBranchEnc<Then> ? false : true>;
  function when<Cond extends BranchInput, Else extends BranchInput>(
    condition: Cond,
    branches: { readonly then?: undefined; readonly else: Else },
  ): Schema<unknown, unknown, false extends ResolveBranchEnc<Else> ? false : true>;
  function when(
    condition: BranchInput,
    branches: { readonly then?: BranchInput | undefined; readonly else?: BranchInput | undefined },
  ): AnySchema {
    const node: ConditionalNode = {
      kind: "conditional",
      condition: toBranchIr(condition, true),
      ...(branches.then !== undefined ? { thenBranch: toBranchIr(branches.then, false) } : {}),
      ...(branches.else !== undefined ? { elseBranch: toBranchIr(branches.else, false) } : {}),
    };
    return wrap(node);
  }

  let jsonValueSchema: Schema<JsonValue> | undefined;

  const builders = {
    string,
    number,

    boolean(opts?: { readonly message?: string }): Schema<boolean> {
      return wrap<boolean>({
        kind: "boolean",
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      });
    },

    bigint(opts?: BigIntOptions): Schema<bigint> {
      const node: BigIntNode = {
        kind: "bigint",
        ...(opts?.min !== undefined ? { min: opts.min } : {}),
        ...(opts?.max !== undefined ? { max: opts.max } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap<bigint>(node);
    },

    date(opts?: DateOptions): Schema<Date> {
      const min = opts?.min !== undefined ? opts.min.getTime() : undefined;
      const max = opts?.max !== undefined ? opts.max.getTime() : undefined;
      if (Number.isNaN(min) || Number.isNaN(max)) throw new RangeError("Invalid date bound");
      const node: DateNode = {
        kind: "date",
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap<Date>(node);
    },

    blob(opts?: BlobOptions): Schema<Blob> {
      return wrap<Blob>(makeBlobNode(false, opts));
    },

    file(opts?: FileOptions): Schema<File> {
      return wrap<File>(makeBlobNode(true, opts));
    },

    uint8Array(opts?: BinaryOptions): Schema<Uint8Array> {
      const min = opts?.length !== undefined ? opts.length : opts?.min;
      const max = opts?.length !== undefined ? opts.length : opts?.max;
      if ((min !== undefined && Number.isNaN(min)) || (max !== undefined && Number.isNaN(max))) {
        throw new RangeError("Invalid byte length bound");
      }
      const node: Uint8ArrayNode = {
        kind: "uint8array",
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap<Uint8Array>(node);
    },

    symbol(): Schema<symbol> {
      const node: SymbolNode = { kind: "symbol" };
      return wrap<symbol>(node);
    },

    null(): Schema<null> {
      return wrap<null>({ kind: "null" });
    },

    undefined(): Schema<undefined> {
      return wrap<undefined>({ kind: "undefined" });
    },

    unknown(): Schema<unknown> {
      return wrap<unknown>({ kind: "unknown" });
    },

    never(): Schema<never> {
      return wrap<never>({ kind: "never" });
    },

    literal<const T extends LiteralValue>(
      value: T,
      opts?: { readonly message?: string },
    ): Schema<T> {
      const node: LiteralNode = {
        kind: "literal",
        value,
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap<T>(node);
    },

    enum<const T extends readonly [string | number, ...(string | number)[]]>(
      values: T,
      opts?: { readonly message?: string },
    ): Schema<T[number]> {
      const node: EnumNode = {
        kind: "enum",
        values: Object.freeze([...new Set(values)]),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap<T[number]>(node);
    },

    object<Shape extends ObjectShape>(shape: Shape, opts?: ObjectOptions): ObjectSchema<Shape> {
      return wrapObjectWithProtos<Shape>(objectNode(objectProps(shape), opts), protos);
    },

    array<S extends AnySchema>(
      item: S,
      opts?: ArrayOptions,
    ): Schema<InferOut<S>[], InferIn<S>[], IsEncodable<S>> {
      return wrap(arrayNode(item.__ir, opts));
    },

    tuple,

    record<K extends StringOutputSchema, V extends AnySchema>(
      key: K,
      value: V,
      opts?: RecordOptions,
    ): Schema<
      SparseRecord<InferOut<K>, InferOut<V>>,
      SparseRecord<InferIn<K>, InferIn<V>>,
      false extends IsEncodable<K> | IsEncodable<V> ? false : true
    > {
      const node: RecordNode = {
        kind: "record",
        key: key.__ir,
        value: value.__ir,
        ...(opts?.minProps !== undefined ? { minProps: opts.minProps } : {}),
        ...(opts?.maxProps !== undefined ? { maxProps: opts.maxProps } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap(node);
    },

    map<K extends AnySchema, V extends AnySchema>(
      key: K,
      value: V,
      opts?: CollectionOptions,
    ): Schema<
      Map<InferOut<K>, InferOut<V>>,
      Map<InferIn<K>, InferIn<V>>,
      false extends IsEncodable<K> | IsEncodable<V> ? false : true
    > {
      const node: MapNode = {
        kind: "map",
        key: key.__ir,
        value: value.__ir,
        ...(opts?.min !== undefined ? { min: opts.min } : {}),
        ...(opts?.max !== undefined ? { max: opts.max } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap(node);
    },

    set<T extends AnySchema>(
      item: T,
      opts?: CollectionOptions,
    ): Schema<Set<InferOut<T>>, Set<InferIn<T>>, IsEncodable<T>> {
      const node: SetNode = {
        kind: "set",
        item: item.__ir,
        ...(opts?.min !== undefined ? { min: opts.min } : {}),
        ...(opts?.max !== undefined ? { max: opts.max } : {}),
        ...(opts?.message !== undefined ? { message: opts.message } : {}),
      };
      return wrap(node);
    },

    instanceOf<Ctor extends abstract new (...args: never[]) => unknown>(
      ctor: Ctor,
    ): Schema<InstanceType<Ctor>> {
      const node: InstanceOfNode = {
        kind: "instanceof",
        name: ctor.name || "Instance",
        ctor,
      };
      return wrap<InstanceType<Ctor>>(node);
    },

    union<const Options extends readonly [AnySchema, AnySchema, ...AnySchema[]]>(
      options: Options,
    ): Schema<
      InferOut<Options[number]>,
      InferIn<Options[number]>,
      false extends IsEncodable<Options[number]> ? false : true
    > {
      const node: UnionNode = {
        kind: "union",
        options: Object.freeze(options.map((o) => o.__ir)),
      };
      return wrap(node);
    },

    discriminatedUnion<const Options extends readonly [AnySchema, AnySchema, ...AnySchema[]]>(
      discriminatorKey: string,
      options: Options,
    ): Schema<
      InferOut<Options[number]>,
      InferIn<Options[number]>,
      false extends IsEncodable<Options[number]> ? false : true
    > {
      const node: UnionNode = {
        kind: "union",
        discriminator: discriminatorKey,
        options: Object.freeze(options.map((o) => o.__ir)),
      };
      if (!unionDiscriminator(node))
        throw new TypeError(
          `s.discriminatedUnion('${discriminatorKey}') requires object branches with distinct, required literal or enum tags`,
        );
      return wrap(node);
    },

    xor<const Options extends readonly [AnySchema, AnySchema, ...AnySchema[]]>(
      options: Options,
    ): Schema<
      InferOut<Options[number]>,
      InferIn<Options[number]>,
      false extends IsEncodable<Options[number]> ? false : true
    > {
      const node: XorNode = {
        kind: "xor",
        options: Object.freeze(options.map((o) => o.__ir)),
      };
      return wrap(node);
    },

    intersection<A extends AnySchema, B extends AnySchema>(
      left: A,
      right: B,
    ): Schema<
      InferOut<A> & InferOut<B>,
      InferIn<A> & InferIn<B>,
      false extends IsEncodable<A> | IsEncodable<B> ? false : true
    > {
      const node: IntersectionNode = {
        kind: "intersection",
        left: left.__ir,
        right: right.__ir,
      };
      return wrap(node);
    },

    when,

    recursive<Out, In = Out, Encodable extends boolean = true>(
      builder: (
        self: Schema<Out, In, Encodable>,
      ) => AnySchema & { readonly "~types"?: SchemaTypes<Out, In, Encodable, boolean, boolean> },
      id?: string,
    ): Schema<Out, In, Encodable> {
      const resolvedId = id ?? `Recursive_${++autoStepSeq}`;
      const self: Schema<Out, In, Encodable> = createLazySchema<Out, In, Encodable>(
        resolvedId,
        () => builder(self),
        protos,
      );
      return self;
    },

    codec<Wire extends AnySchema, Domain extends AnySchema>(
      spec: CodecSpec<Wire, Domain>,
    ): Schema<
      InferOut<Domain>,
      InferIn<Wire>,
      false extends IsEncodable<Wire> | IsEncodable<Domain> ? false : true
    > {
      const node: CodecNode = {
        kind: "codec",
        name: spec.name,
        wire: spec.wire.__ir,
        domain: spec.domain.__ir,
        decode: spec.decode as (w: unknown) => unknown,
        encode: spec.encode as (d: unknown) => unknown,
        ...(spec.stringifyWireDirect !== undefined
          ? { stringifyWireDirect: spec.stringifyWireDirect as (d: unknown) => string }
          : {}),
      };
      return wrap(node);
    },

    custom<T>(name: string, predicate: (value: unknown) => value is T): Schema<T> {
      const node: CustomNode = {
        kind: "custom",
        name,
        predicate,
      };
      return wrap<T>(node);
    },

    json(): Schema<JsonValue> {
      if (jsonValueSchema === undefined) {
        jsonValueSchema = builders.recursive<JsonValue>(
          (self) =>
            builders.union([
              string(),
              number({ finite: true }),
              builders.boolean(),
              builders.null(),
              builders.array(self),
              wrap<Record<string, JsonValue>>({
                kind: "record",
                key: STRING_OUTPUT,
                value: self.__ir,
                plainObject: true,
              }),
            ]),
          "JsonValue",
        );
      }
      return jsonValueSchema;
    },

    templateLiteral<const Parts extends readonly [TemplateLiteralPart, ...TemplateLiteralPart[]]>(
      parts: Parts,
    ): Schema<TemplateLiteralOut<Parts>> {
      const node: StringNode = {
        kind: "string",
        pattern: templatePattern(
          parts.map((part) => (typeof part === "object" ? templatePart(part.__ir) : String(part))),
        ),
      };
      return wrap<TemplateLiteralOut<Parts>>(node);
    },

    // === Pure-IR Shorthands (full JSON Schema, static analysis & zero-dep AOT) ===
    uuid: fmt("uuid"),
    email: fmt("email"),
    url: fmt("url"),
    ipv4: fmt("ipv4"),
    ipv6: fmt("ipv6"),
    ulid: fmt("ulid"),
    base64: fmt("base64"),
    base64url: fmt("base64url"),
    jwt: fmt("jwt"),
    cuid2: fmt("cuid2"),
    nanoid: fmt("nanoid"),
    hexColor: fmt("hex-color"),
    mac: fmt("mac"),
    e164: fmt("e164"),
    isoDate: fmt("iso-date"),
    isoDateTime: fmt("iso-datetime"),
    isoTime: fmt("iso-time"),
    asciiId: fmt("ascii-id"),
    nonEmpty(this: void, opts?: Omit<StringOptions, "min">): Schema<string> {
      return string({ ...opts, min: 1 });
    },
    int: numPreset<"int">({ int: true }),
    safeInt: numPreset<"int" | "safeInt">({ int: true, safeInt: true }),
    int32: numPreset<"int" | "min" | "max">({ int: true, min: -2147483648, max: 2147483647 }),
    uint32: numPreset<"int" | "min" | "max">({ int: true, min: 0, max: 4294967295 }),
    positiveInt: numPreset<"int" | "min">({ int: true, min: 1 }),
    nonNegativeInt: numPreset<"int" | "min">({ int: true, min: 0 }),
  } as const;

  return builders;
}

export type SchemaBuilders = ReturnType<typeof createSchemaBuilders>;

/** Pure-IR schema builders with ZERO interpreter dependency. */
export const s = createSchemaBuilders();
