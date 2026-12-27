import { unionDiscriminator } from "./walk.ts";
import { isSchemaValue } from "./schema-value.ts";
import { isolatePattern } from "./regex.ts";
import { templatePart, templatePattern } from "./template.ts";
import type {
  AnySchema,
  ArrayNode,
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
  ObjectNode,
  ObjectOptions,
  ObjectOut,
  ObjectPropDef,
  ObjectSchema,
  ObjectShape,
  RecordNode,
  RefineOptions,
  Schema,
  SchemaMeta,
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

const MIME_RULE_RE = /^(?:\*\/\*|[!#$%&'*+\-.^_`|~0-9a-z]+\/(?:\*|[!#$%&'*+\-.^_`|~0-9a-z]+))$/;

function normalizeMimeList(mime: string | readonly string[]): readonly string[] {
  const raw = typeof mime === "string" ? [mime] : mime;
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const parts = entry.split(";");
    const essence = parts[0]!.trim().toLowerCase();
    if (!MIME_RULE_RE.test(essence)) {
      throw new RangeError(`Invalid MIME type: ${JSON.stringify(entry)}`);
    }
    const params = parts
      .slice(1)
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.length > 0);
    if (essence.includes("*") && params.length > 0) {
      throw new RangeError(
        `Wildcard MIME type cannot include parameters: ${JSON.stringify(entry)}`,
      );
    }
    const norm = params.length > 0 ? `${essence};${params.join(";")}` : essence;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  if (out.length === 0) throw new RangeError("MIME list must contain at least one type");
  return Object.freeze(out);
}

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

function mergeMeta(a?: SchemaMeta, b?: SchemaMeta): SchemaMeta | undefined {
  if (a === undefined) return b === undefined ? undefined : Object.freeze({ ...b });
  if (b === undefined) return a;
  return Object.freeze({ ...a, ...b });
}

// Optionality describes presence on the wire. Never move a default outside
// a transform or refinement. Decoding a missing field must run that chain.
function liftObjectPropOptional(node: IRNode): Pick<ObjectPropDef, "schema" | "optional"> {
  if (node.kind === "optional") {
    const inner = liftObjectPropOptional(node.inner).schema;
    const meta = mergeMeta(inner.meta, node.meta);
    const schema =
      meta !== undefined && meta !== inner.meta ? Object.freeze({ ...inner, meta }) : inner;
    return { schema, optional: true };
  }
  if (node.kind === "readonly" || node.kind === "refine" || node.kind === "transform") {
    const lifted = liftObjectPropOptional(node.inner);
    return {
      schema:
        lifted.schema === node.inner ? node : Object.freeze({ ...node, inner: lifted.schema }),
      optional: lifted.optional,
    };
  }
  return { schema: node, optional: node.kind === "default" };
}

function withoutPropertyDefault(node: IRNode): IRNode {
  if (node.kind === "default" || node.kind === "optional")
    return withoutPropertyDefault(node.inner);
  if (node.kind === "readonly" || node.kind === "refine" || node.kind === "transform") {
    const inner = withoutPropertyDefault(node.inner);
    if (inner !== node.inner) return Object.freeze({ ...node, inner });
  }
  return node;
}

function objectProps(shape: ObjectShape): ObjectPropDef[] {
  return Object.keys(shape).map((key) =>
    Object.freeze({ key, ...liftObjectPropOptional(shape[key]!.__ir) }),
  );
}

function objectNode(props: ObjectPropDef[], opts?: ObjectOptions, base?: ObjectNode): ObjectNode {
  return {
    kind: "object",
    props: Object.freeze(props),
    extraKeys: opts?.extraKeys ?? base?.extraKeys ?? "strip",
    ...(opts?.extraKeys !== undefined || base?.explicitExtraKeys
      ? { explicitExtraKeys: true }
      : {}),
    ...(opts?.minProps !== undefined ? { minProps: opts.minProps } : {}),
    ...(opts?.maxProps !== undefined ? { maxProps: opts.maxProps } : {}),
    ...(opts?.message !== undefined ? { message: opts.message } : {}),
  };
}
function requireObject(schema: AnySchema): ObjectNode {
  if (schema.__ir.kind !== "object") throw new TypeError("Expected an object schema");
  return schema.__ir;
}
function withKeys(schema: AnySchema, extraKeys: ObjectNode["extraKeys"]): AnySchema {
  return wrapWithProto(
    { ...requireObject(schema), extraKeys, explicitExtraKeys: true },
    protoOf(schema),
  );
}
function selectKeys(
  schema: AnySchema,
  keys: readonly string[],
  keep: boolean,
  opts?: ObjectOptions,
): AnySchema {
  const base = requireObject(schema);
  const names = new Set(keys);
  const props = base.props.filter((p) => names.has(p.key) === keep);
  return wrapWithProto(objectNode(props, opts, base), protoOf(schema));
}
function extendObject(
  schema: AnySchema,
  extra: readonly ObjectPropDef[],
  opts?: ObjectOptions,
  policy?: ObjectNode,
): AnySchema {
  const base = requireObject(schema);
  const props = new Map(base.props.map((p) => [p.key, p]));
  for (const prop of extra) props.set(prop.key, prop);
  return wrapWithProto(
    objectNode([...props.values()], opts, policy?.explicitExtraKeys ? policy : base),
    protoOf(schema),
  );
}
function arrayNode(item: IRNode, opts?: ArrayOptions): ArrayNode {
  const min = opts?.length ?? opts?.min,
    max = opts?.length ?? opts?.max;
  return {
    kind: "array",
    item,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    unique: opts?.unique === true,
    ...(opts?.message !== undefined ? { message: opts.message } : {}),
  };
}

function protoOf(x: unknown): object {
  return Object.getPrototypeOf(x) as object;
}

const STRING_OUTPUT = Object.freeze({ kind: "string" } as const);
const PURE_METHODS: Record<string, unknown> = {
  // ---- Fluent suffix modifiers ----
  optional(this: AnySchema): AnySchema {
    return wrapWithProto({ kind: "optional", inner: this.__ir }, protoOf(this));
  },
  nullable(this: AnySchema): AnySchema {
    return wrapWithProto({ kind: "nullable", inner: this.__ir }, protoOf(this));
  },
  undefinable(this: AnySchema): AnySchema {
    return wrapWithProto({ kind: "undefinable", inner: this.__ir }, protoOf(this));
  },
  nullish(this: AnySchema): AnySchema {
    return wrapWithProto(
      {
        kind: "nullable",
        inner: Object.freeze({ kind: "undefinable", inner: this.__ir }),
      },
      protoOf(this),
    );
  },
  default(this: AnySchema, defaultValue: unknown): AnySchema {
    return wrapWithProto(
      {
        kind: "default",
        inner: this.__ir,
        defaultValue,
        isFactory: typeof defaultValue === "function",
      },
      protoOf(this),
    );
  },
  catch(this: AnySchema, fallbackValue: unknown): AnySchema {
    return wrapWithProto(
      {
        kind: "catch",
        inner: this.__ir,
        fallbackValue,
        isFactory: typeof fallbackValue === "function",
      },
      protoOf(this),
    );
  },
  readonly(this: AnySchema): AnySchema {
    return wrapWithProto({ kind: "readonly", inner: this.__ir }, protoOf(this));
  },
  brand(this: AnySchema): AnySchema {
    return wrapWithProto(this.__ir, protoOf(this));
  },
  array(this: AnySchema, opts?: ArrayOptions): AnySchema {
    return wrapWithProto(arrayNode(this.__ir, opts), protoOf(this));
  },

  // ---- First-class AI & Review metadata ----
  describe(this: AnySchema, description: string): AnySchema {
    const nextMeta = mergeMeta(this.__ir.meta, { description });
    return wrapWithProto(
      { ...this.__ir, ...(nextMeta !== undefined ? { meta: nextMeta } : {}) },
      protoOf(this),
    );
  },
  meta(this: AnySchema, meta: SchemaMeta): AnySchema {
    const nextMeta = mergeMeta(this.__ir.meta, meta);
    return wrapWithProto(
      { ...this.__ir, ...(nextMeta !== undefined ? { meta: nextMeta } : {}) },
      protoOf(this),
    );
  },

  // ---- Refinements, transforms & algebraic combinators ----
  refine(
    this: AnySchema,
    fn: (v: unknown) => boolean,
    optsOrMessage?: string | RefineOptions,
  ): AnySchema {
    const opts: RefineOptions =
      typeof optsOrMessage === "string" ? { message: optsOrMessage } : (optsOrMessage ?? {});
    const id = opts.id ?? (fn.name || "refine");
    const chk: CheckFn = {
      id,
      fn,
      ...(opts.message !== undefined ? { message: opts.message } : {}),
      ...(opts.path !== undefined && opts.path.length > 0
        ? { path: Object.freeze([...opts.path]) }
        : {}),
    };
    return wrapWithProto({ kind: "refine", inner: this.__ir, check: chk }, protoOf(this));
  },
  transform(
    this: AnySchema,
    output: AnySchema,
    fn: (v: unknown) => unknown,
    name?: string,
  ): AnySchema {
    if (!isSchemaValue(output) || typeof fn !== "function")
      throw new TypeError("transform requires an output schema and a converter");
    const resolvedName = name ?? (fn.name || "transform");
    return wrapWithProto(
      { kind: "transform", name: resolvedName, inner: this.__ir, output: output.__ir, fn },
      protoOf(this),
    );
  },
  or(this: AnySchema, other: AnySchema): AnySchema {
    return wrapWithProto(
      { kind: "union", options: Object.freeze([this.__ir, other.__ir]) },
      protoOf(this),
    );
  },
  and(this: AnySchema, other: AnySchema): AnySchema {
    return wrapWithProto(
      { kind: "intersection", left: this.__ir, right: other.__ir },
      protoOf(this),
    );
  },

  // ---- String-only fluent transforms (compiler intrinsics: zero runtime deps!) ----
  trim(this: AnySchema): AnySchema {
    return wrapWithProto(
      {
        kind: "transform",
        output: STRING_OUTPUT,
        name: "trim",
        builtin: "trim",
        inner: this.__ir,
        fn: (v: unknown) => (v as string).trim(),
      },
      protoOf(this),
    );
  },
  toLowerCase(this: AnySchema): AnySchema {
    return wrapWithProto(
      {
        kind: "transform",
        output: STRING_OUTPUT,
        name: "toLowerCase",
        builtin: "toLowerCase",
        inner: this.__ir,
        fn: (v: unknown) => (v as string).toLowerCase(),
      },
      protoOf(this),
    );
  },
  toUpperCase(this: AnySchema): AnySchema {
    return wrapWithProto(
      {
        kind: "transform",
        output: STRING_OUTPUT,
        name: "toUpperCase",
        builtin: "toUpperCase",
        inner: this.__ir,
        fn: (v: unknown) => (v as string).toUpperCase(),
      },
      protoOf(this),
    );
  },

  // ---- Object-only fluent combinators ----
  strict(this: AnySchema) {
    return withKeys(this, "reject");
  },
  passthrough(this: AnySchema) {
    return withKeys(this, "passthrough");
  },
  strip(this: AnySchema) {
    return withKeys(this, "strip");
  },
  pick(this: AnySchema, keys: readonly string[], opts?: ObjectOptions) {
    return selectKeys(this, keys, true, opts);
  },
  omit(this: AnySchema, keys: readonly string[], opts?: ObjectOptions) {
    return selectKeys(this, keys, false, opts);
  },
  partial(this: AnySchema, opts?: ObjectOptions) {
    const base = requireObject(this);
    const props = base.props.map((p) =>
      Object.freeze({ key: p.key, schema: withoutPropertyDefault(p.schema), optional: true }),
    );
    return wrapWithProto(objectNode(props, opts, base), protoOf(this));
  },
  extend(this: AnySchema, shape: ObjectShape, opts?: ObjectOptions) {
    return extendObject(this, objectProps(shape), opts);
  },
  merge(this: AnySchema, other: AnySchema, opts?: ObjectOptions) {
    const right = requireObject(other);
    return extendObject(this, right.props, opts, right);
  },
};

const PURE_SCHEMA_PROTO = Object.freeze(PURE_METHODS);
function wrapWithProto<
  Out,
  In = Out,
  Encodable extends boolean = true,
  Optional extends boolean = false,
>(ir: IRNode, proto: object): Schema<Out, In, Encodable, Optional> {
  const obj = Object.create(proto) as { __ir: IRNode };
  obj.__ir = Object.freeze(ir);
  return Object.freeze(obj) as unknown as Schema<Out, In, Encodable, Optional>;
}

function wrapObjectWithProto<Shape extends ObjectShape>(
  ir: ObjectNode,
  proto: object,
): ObjectSchema<Shape> {
  return wrapWithProto(ir, proto) as ObjectSchema<Shape>;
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
  return wrapWithProto({ kind: "refine", inner: schema.__ir, check }, protoOf(schema));
}

function createLazySchema<Out, In = Out, Encodable extends boolean = true>(
  id: string,
  getter: () => AnySchema,
  proto: object = PURE_SCHEMA_PROTO,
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
  return wrapWithProto<Out, In, Encodable>(node, proto);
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

export function createSchemaBuilders(extend?: (parent: object) => object) {
  const proto = extend?.(PURE_SCHEMA_PROTO) ?? PURE_SCHEMA_PROTO;
  const wrap = <Out, In = Out, Encodable extends boolean = true, Optional extends boolean = false>(
    ir: IRNode,
  ): Schema<Out, In, Encodable, Optional> => wrapWithProto(ir, proto);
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
    string(this: void, opts?: StringOptions): Schema<string> {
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
    },

    number(this: void, opts?: NumberOptions): Schema<number> {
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
    },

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
      return wrapObjectWithProto<Shape>(objectNode(objectProps(shape), opts), proto);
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
      opts?: { readonly minProps?: number; readonly maxProps?: number; readonly message?: string },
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
        proto,
      );
      return self;
    },

    codec<Wire extends AnySchema, Domain extends AnySchema>(
      spec: CodecSpec<Wire, Domain>,
      builtin?: BuiltinCodecId,
    ): Schema<
      InferOut<Domain>,
      InferIn<Wire>,
      false extends IsEncodable<Wire> | IsEncodable<Domain> ? false : true
    > {
      // A built-in's options describe a single field. Apply its message
      // to malformed wire values too. jsonString wraps a separate user schema.
      const message = builtin && builtin !== "jsonString" ? spec.domain.__ir.message : undefined;
      const wire = spec.wire.__ir;
      const node: CodecNode = {
        kind: "codec",
        name: spec.name,
        ...(builtin !== undefined ? { builtin } : {}),
        ...(message !== undefined ? { message } : {}),
        wire:
          wire.kind === "string" &&
          (builtin === "intString" || builtin === "bigintString" || builtin === "numberString")
            ? Object.freeze({
                ...wire,
                patternName:
                  builtin === "numberString" ? ("number" as const) : ("integer" as const),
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
              builders.string(),
              builders.number({ finite: true }),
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
    uuid(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "uuid" });
    },
    email(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "email" });
    },
    url(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "url" });
    },
    ipv4(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "ipv4" });
    },
    ipv6(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "ipv6" });
    },
    ulid(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "ulid" });
    },
    base64(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "base64" });
    },
    base64url(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "base64url" });
    },
    jwt(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "jwt" });
    },
    cuid2(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "cuid2" });
    },
    nanoid(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "nanoid" });
    },
    hexColor(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "hex-color" });
    },
    mac(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "mac" });
    },
    e164(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "e164" });
    },
    isoDate(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "iso-date" });
    },
    isoDateTime(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "iso-datetime" });
    },
    isoTime(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "iso-time" });
    },
    asciiId(this: void, opts?: Omit<StringOptions, "format">): Schema<string> {
      return builders.string({ ...opts, format: "ascii-id" });
    },
    nonEmpty(this: void, opts?: Omit<StringOptions, "min">): Schema<string> {
      return builders.string({ ...opts, min: 1 });
    },
    int(this: void, opts?: Omit<NumberOptions, "int">): Schema<number> {
      return builders.number({ ...opts, int: true });
    },
    safeInt(this: void, opts?: Omit<NumberOptions, "int" | "safeInt">): Schema<number> {
      return builders.number({ ...opts, safeInt: true });
    },
    int32(this: void, opts?: Omit<NumberOptions, "int" | "min" | "max">): Schema<number> {
      return builders.number({ ...opts, int: true, min: -2147483648, max: 2147483647 });
    },
    uint32(this: void, opts?: Omit<NumberOptions, "int" | "min" | "max">): Schema<number> {
      return builders.number({ ...opts, int: true, min: 0, max: 4294967295 });
    },
    positiveInt(this: void, opts?: Omit<NumberOptions, "int" | "min">): Schema<number> {
      return builders.number({ ...opts, int: true, min: 1 });
    },
    nonNegativeInt(this: void, opts?: Omit<NumberOptions, "int" | "min">): Schema<number> {
      return builders.number({ ...opts, int: true, min: 0 });
    },
  } as const;

  return builders;
}

export type SchemaBuilders = ReturnType<typeof createSchemaBuilders>;

/** Pure-IR schema builders with ZERO interpreter dependency. */
export const s = createSchemaBuilders();
