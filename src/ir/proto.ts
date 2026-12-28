// Tiered prototype hierarchy for immutable schema instances (base / string / object).
import type { CheckFn, IRNode, ObjectNode } from "./ast.ts";
import {
  arrayNode,
  extendObject,
  mergeMeta,
  objectProps,
  partialObject,
  requireObject,
  selectKeys,
  withExtraKeys,
} from "./object-ops.ts";
import type { ArrayOptions, ObjectOptions, RefineOptions, SchemaMeta } from "./options.ts";
import type { AnySchema, ObjectSchema, ObjectShape, Schema } from "./schema-types.ts";
import { isSchemaValue } from "./schema-value.ts";

export interface SchemaProtoSet {
  readonly base: object;
  readonly string: object;
  readonly object: object;
}

export const STRING_OUTPUT = Object.freeze({ kind: "string" } as const);

function requireString(v: unknown): string {
  if (typeof v !== "string") throw new TypeError("Expected string");
  return v;
}
const trimFn = (v: unknown): string => requireString(v).trim();
const toLowerCaseFn = (v: unknown): string => requireString(v).toLowerCase();
const toUpperCaseFn = (v: unknown): string => requireString(v).toUpperCase();

const PROTO_SETS = new WeakMap<object, SchemaProtoSet>();
const STRING_OUTPUT_CACHE = new WeakMap<IRNode, boolean>();

/**
 * Returns true iff the schema's TS output type can satisfy `[Out] extends [string]`
 * (so `.trim()` / `.toLowerCase()` / `.toUpperCase()` never crash at runtime on TS-valid
 * `never`, `custom<string>`, `recursive<string>`, or unions/conditionals containing them).
 */
function isStringOutputNode(node: IRNode): boolean {
  const cached = STRING_OUTPUT_CACHE.get(node);
  if (cached !== undefined) return cached;
  let result: boolean;
  switch (node.kind) {
    case "string":
    case "never":
    case "custom":
    case "lazy":
      result = true;
      break;
    case "literal":
      result = typeof node.value === "string";
      break;
    case "enum":
      result = node.values.length > 0 && node.values.every((v) => typeof v === "string");
      break;
    case "optional":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
      result = isStringOutputNode(node.inner);
      break;
    case "transform":
      result = isStringOutputNode(node.output);
      break;
    case "codec":
      result = isStringOutputNode(node.domain);
      break;
    case "union":
    case "xor":
      result = node.options.length > 0 && node.options.every(isStringOutputNode);
      break;
    case "conditional":
      result =
        node.thenBranch !== undefined &&
        node.elseBranch !== undefined &&
        isStringOutputNode(node.thenBranch) &&
        isStringOutputNode(node.elseBranch);
      break;
    case "intersection":
      result = isStringOutputNode(node.left) || isStringOutputNode(node.right);
      break;
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "blob":
    case "uint8array":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "nullable":
    case "undefinable":
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "instanceof":
      result = false;
      break;
    default: {
      const _: never = node;
      void _;
      result = false;
      break;
    }
  }
  STRING_OUTPUT_CACHE.set(node, result);
  return result;
}

function protoForNode(node: IRNode, protos: SchemaProtoSet): object {
  if (node.kind === "object") return protos.object;
  if (isStringOutputNode(node)) return protos.string;
  return protos.base;
}

export function wrapWithProtos<
  Out,
  In = Out,
  Encodable extends boolean = true,
  Optional extends boolean = false,
>(ir: IRNode, protos: SchemaProtoSet): Schema<Out, In, Encodable, Optional> {
  const obj = Object.create(protoForNode(ir, protos)) as { __ir: IRNode };
  obj.__ir = Object.freeze(ir);
  return Object.freeze(obj) as unknown as Schema<Out, In, Encodable, Optional>;
}

export function wrapObjectWithProtos<Shape extends ObjectShape>(
  ir: ObjectNode,
  protos: SchemaProtoSet,
): ObjectSchema<Shape> {
  return wrapWithProtos(ir, protos) as ObjectSchema<Shape>;
}

export function createSchemaProtoSet(runtimeBase?: object): SchemaProtoSet {
  const baseProto = Object.create(runtimeBase ?? Object.prototype) as Record<string, unknown>;
  const stringProto = Object.create(baseProto) as Record<string, unknown>;
  const objectProto = Object.create(baseProto) as Record<string, unknown>;
  const protos: SchemaProtoSet = Object.freeze({
    base: baseProto,
    string: stringProto,
    object: objectProto,
  });
  const wrap = (ir: IRNode): AnySchema => wrapWithProtos(ir, protos);

  Object.assign(baseProto, {
    // ---- Fluent suffix modifiers ----
    optional(this: AnySchema): AnySchema {
      return wrap({ kind: "optional", inner: this.__ir });
    },
    nullable(this: AnySchema): AnySchema {
      return wrap({ kind: "nullable", inner: this.__ir });
    },
    undefinable(this: AnySchema): AnySchema {
      return wrap({ kind: "undefinable", inner: this.__ir });
    },
    nullish(this: AnySchema): AnySchema {
      return wrap({
        kind: "nullable",
        inner: Object.freeze({ kind: "undefinable", inner: this.__ir }),
      });
    },
    default(this: AnySchema, defaultValue: unknown): AnySchema {
      return wrap({
        kind: "default",
        inner: this.__ir,
        defaultValue,
        isFactory: typeof defaultValue === "function",
      });
    },
    catch(this: AnySchema, fallbackValue: unknown): AnySchema {
      return wrap({
        kind: "catch",
        inner: this.__ir,
        fallbackValue,
        isFactory: typeof fallbackValue === "function",
      });
    },
    readonly(this: AnySchema): AnySchema {
      return wrap({ kind: "readonly", inner: this.__ir });
    },
    brand(this: AnySchema): AnySchema {
      return wrap(this.__ir);
    },
    array(this: AnySchema, opts?: ArrayOptions): AnySchema {
      return wrap(arrayNode(this.__ir, opts));
    },

    // ---- First-class AI & Review metadata ----
    describe(this: AnySchema, description: string): AnySchema {
      const nextMeta = mergeMeta(this.__ir.meta, { description });
      return wrap({ ...this.__ir, ...(nextMeta !== undefined ? { meta: nextMeta } : {}) });
    },
    meta(this: AnySchema, meta: SchemaMeta): AnySchema {
      const nextMeta = mergeMeta(this.__ir.meta, meta);
      return wrap({ ...this.__ir, ...(nextMeta !== undefined ? { meta: nextMeta } : {}) });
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
      return wrap({ kind: "refine", inner: this.__ir, check: chk });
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
      return wrap({
        kind: "transform",
        name: resolvedName,
        inner: this.__ir,
        output: output.__ir,
        fn,
      });
    },
    or(this: AnySchema, other: AnySchema): AnySchema {
      return wrap({ kind: "union", options: Object.freeze([this.__ir, other.__ir]) });
    },
    and(this: AnySchema, other: AnySchema): AnySchema {
      return wrap({ kind: "intersection", left: this.__ir, right: other.__ir });
    },
  });

  Object.assign(stringProto, {
    // ---- String-only fluent transforms (compiler intrinsics: zero runtime deps!) ----
    trim(this: AnySchema): AnySchema {
      return wrap({
        kind: "transform",
        output: STRING_OUTPUT,
        name: "trim",
        builtin: "trim",
        inner: this.__ir,
        fn: trimFn,
      });
    },
    toLowerCase(this: AnySchema): AnySchema {
      return wrap({
        kind: "transform",
        output: STRING_OUTPUT,
        name: "toLowerCase",
        builtin: "toLowerCase",
        inner: this.__ir,
        fn: toLowerCaseFn,
      });
    },
    toUpperCase(this: AnySchema): AnySchema {
      return wrap({
        kind: "transform",
        output: STRING_OUTPUT,
        name: "toUpperCase",
        builtin: "toUpperCase",
        inner: this.__ir,
        fn: toUpperCaseFn,
      });
    },
  });

  Object.assign(objectProto, {
    // ---- Object-only fluent combinators ----
    strict(this: AnySchema): AnySchema {
      return wrap(withExtraKeys(this, "reject"));
    },
    passthrough(this: AnySchema): AnySchema {
      return wrap(withExtraKeys(this, "passthrough"));
    },
    strip(this: AnySchema): AnySchema {
      return wrap(withExtraKeys(this, "strip"));
    },
    pick(this: AnySchema, keys: readonly string[], opts?: ObjectOptions): AnySchema {
      return wrap(selectKeys(this, keys, true, opts));
    },
    omit(this: AnySchema, keys: readonly string[], opts?: ObjectOptions): AnySchema {
      return wrap(selectKeys(this, keys, false, opts));
    },
    partial(this: AnySchema, opts?: ObjectOptions): AnySchema {
      return wrap(partialObject(this, opts));
    },
    extend(this: AnySchema, shape: ObjectShape, opts?: ObjectOptions): AnySchema {
      return wrap(extendObject(this, objectProps(shape), opts));
    },
    merge(this: AnySchema, other: AnySchema, opts?: ObjectOptions): AnySchema {
      const right = requireObject(other);
      return wrap(extendObject(this, right.props, opts, right));
    },
  });

  Object.freeze(baseProto);
  Object.freeze(stringProto);
  Object.freeze(objectProto);
  PROTO_SETS.set(baseProto, protos);
  PROTO_SETS.set(stringProto, protos);
  PROTO_SETS.set(objectProto, protos);
  return protos;
}

export const PURE_SCHEMA_PROTOS = createSchemaProtoSet();

export function protoSetOf(schema: AnySchema): SchemaProtoSet {
  return PROTO_SETS.get(Object.getPrototypeOf(schema) as object) ?? PURE_SCHEMA_PROTOS;
}
