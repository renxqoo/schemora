import { buildBuiltinCodec, type CodecSpec, type SchemaBuilders } from "../ir/builders.ts";
import type { BuiltinCodecId } from "../ir/ast.ts";
import type {
  BigIntOptions,
  DateOptions,
  JsonValue,
  NumberOptions,
  StringOptions,
} from "../ir/options.ts";
import type { AnySchema, InferIn, InferOut, IsEncodable, Schema } from "../ir/schema-types.ts";
import {
  decodeCoerceBigInt,
  decodeCoerceBool,
  decodeCoerceDate,
  decodeCoerceNumber,
  decodeStringBool,
  isCoerceBigIntWire,
  isCoerceBoolWire,
  isCoerceDateWire,
  isCoerceIntWire,
  isCoerceNumberWire,
  isCoerceStringWire,
  isJsonStringWire,
  isStringBoolWire,
} from "../runtime/codecs.ts";

// RFC 3339 4-digit ISO year boundaries so encode(Date) always produces valid YYYY-MM-DD...
const MIN_ISO_DATE = new Date("0000-01-01T00:00:00.000Z");
const MAX_ISO_DATE = new Date("9999-12-31T23:59:59.999Z");

function clampIsoDateOptions(opts?: DateOptions): DateOptions {
  const min =
    opts?.min === undefined || opts.min.getTime() < MIN_ISO_DATE.getTime()
      ? MIN_ISO_DATE
      : opts.min;
  const max =
    opts?.max === undefined || opts.max.getTime() > MAX_ISO_DATE.getTime()
      ? MAX_ISO_DATE
      : opts.max;
  return {
    min,
    max,
    ...(opts?.message !== undefined ? { message: opts.message } : {}),
  };
}

// Scientific-notation-safe numeric wire pattern for arbitrary finite numbers;
// integer strings are restricted to lossless safe integers (no silent precision loss or 1e+21).
const NUMBER_STRING_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const INT_STRING_RE = /^-?(?:0|[1-9]\d*)$/;
const BIGINT_STRING_RE = /^-?\d+$/;

function cachedFactory<F extends (opts?: never) => unknown>(make: F): F {
  let cached: ReturnType<F> | undefined;
  return ((opts?: unknown) =>
    opts === undefined
      ? (cached ??= make() as ReturnType<F>)
      : (make as (o: unknown) => ReturnType<F>)(opts)) as F;
}

function createCodecNamespaces(s: SchemaBuilders) {
  function builtin<Wire extends AnySchema, Domain extends AnySchema>(
    spec: CodecSpec<Wire, Domain> & { readonly builtin: BuiltinCodecId },
  ) {
    return buildBuiltinCodec(spec, spec.builtin);
  }

  const getDefaultJsonString = cachedFactory(() =>
    builtin({
      name: "jsonString",
      builtin: "jsonString",
      wire: s.custom<string>("jsonString", isJsonStringWire),
      domain: s.json(),
      decode: (wire) => JSON.parse(wire) as JsonValue,
      encode: (domain) => JSON.stringify(domain),
    }),
  );

  // Lazy singletons — allocated only if actually called (100% tree-shakeable!)
  const coerce = {
    int: cachedFactory((opts?: Omit<NumberOptions, "int">): Schema<number, number | string, true> =>
      builtin({
        name: "coerceInt",
        builtin: "coerceInt",
        wire: s.custom<number | string>("coerceInt", isCoerceIntWire),
        domain: s.int(opts),
        decode: decodeCoerceNumber,
        encode: (domain) => domain,
        stringifyWireDirect: (domain) => "" + domain,
      }),
    ),
    number: cachedFactory((opts?: NumberOptions): Schema<number, number | string, true> =>
      builtin({
        name: "coerceNumber",
        builtin: "coerceNumber",
        wire: s.custom<number | string>("coerceNumber", isCoerceNumberWire),
        domain: s.number({ ...opts, finite: true }),
        decode: decodeCoerceNumber,
        encode: (domain) => domain,
        stringifyWireDirect: (domain) => "" + domain,
      }),
    ),
    bigint: cachedFactory((opts?: BigIntOptions): Schema<bigint, bigint | number | string, true> =>
      builtin({
        name: "coerceBigInt",
        builtin: "coerceBigInt",
        wire: s.custom<bigint | number | string>("coerceBigInt", isCoerceBigIntWire),
        domain: s.bigint(opts),
        decode: decodeCoerceBigInt,
        encode: (domain) => domain.toString(),
        stringifyWireDirect: (domain) => '"' + domain.toString() + '"',
      }),
    ),
    boolean: cachedFactory((): Schema<boolean, boolean | number | string, true> =>
      builtin({
        name: "coerceBoolean",
        builtin: "coerceBoolean",
        wire: s.custom<boolean | number | string>("coerceBoolean", isCoerceBoolWire),
        domain: s.boolean(),
        decode: decodeCoerceBool,
        encode: (domain) => domain,
        stringifyWireDirect: (domain) => (domain ? "true" : "false"),
      }),
    ),
    date: cachedFactory((opts?: DateOptions): Schema<Date, Date | number | string, true> =>
      builtin({
        name: "coerceDate",
        builtin: "coerceDate",
        wire: s.custom<Date | number | string>("coerceDate", isCoerceDateWire),
        domain: s.date(opts),
        decode: decodeCoerceDate,
        encode: (domain) => domain.toISOString(),
        stringifyWireDirect: (domain) => '"' + domain.toISOString() + '"',
      }),
    ),
    string: cachedFactory(
      (opts?: StringOptions): Schema<string, string | number | boolean | bigint, true> =>
        builtin({
          name: "coerceString",
          builtin: "coerceString",
          wire: s.custom<string | number | boolean | bigint>("coerceString", isCoerceStringWire),
          domain: s.string(opts),
          decode: (wire) => String(wire),
          encode: (domain) => domain,
        }),
    ),
  } as const;

  const codecs = {
    isoDateTime: cachedFactory((opts?: DateOptions): Schema<Date, string, true> =>
      builtin({
        name: "isoDateTime",
        builtin: "isoDateTime",
        wire: s.string({ format: "iso-datetime" }),
        domain: s.date(clampIsoDateOptions(opts)),
        decode: (wire) => new Date(wire),
        encode: (domain) => domain.toISOString(),
        stringifyWireDirect: (domain) => '"' + domain.toISOString() + '"',
      }),
    ),
    isoDate: cachedFactory((opts?: DateOptions): Schema<Date, string, true> =>
      builtin({
        name: "isoDate",
        builtin: "isoDate",
        wire: s.string({ format: "iso-date" }),
        domain: s.date(clampIsoDateOptions(opts)),
        decode: (wire) => new Date(`${wire}T00:00:00.000Z`),
        encode: (domain) => domain.toISOString().slice(0, 10),
        stringifyWireDirect: (domain) => '"' + domain.toISOString().slice(0, 10) + '"',
      }),
    ),
    numberString: cachedFactory((opts?: NumberOptions): Schema<number, string, true> =>
      builtin({
        name: "numberString",
        builtin: "numberString",
        wire: s.string({ pattern: NUMBER_STRING_RE }),
        domain: s.number({ ...opts, finite: true }),
        decode: (wire) => Number(wire),
        encode: (domain) => String(domain),
        stringifyWireDirect: (domain) => '"' + String(domain) + '"',
      }),
    ),
    intString: cachedFactory(
      (opts?: Omit<NumberOptions, "int" | "safeInt">): Schema<number, string, true> =>
        builtin({
          name: "intString",
          builtin: "intString",
          wire: s.string({ pattern: INT_STRING_RE }),
          domain: s.safeInt(opts),
          decode: (wire) => Number(wire),
          encode: (domain) => String(domain),
          stringifyWireDirect: (domain) => '"' + String(domain) + '"',
        }),
    ),
    bigintString: cachedFactory((opts?: BigIntOptions): Schema<bigint, string, true> =>
      builtin({
        name: "bigintString",
        builtin: "bigintString",
        wire: s.string({ pattern: BIGINT_STRING_RE }),
        domain: s.bigint(opts),
        decode: (wire) => BigInt(wire),
        encode: (domain) => domain.toString(),
        stringifyWireDirect: (domain) => '"' + domain.toString() + '"',
      }),
    ),
    stringBool: cachedFactory((): Schema<boolean, string | boolean, true> =>
      builtin({
        name: "stringBool",
        builtin: "stringBool",
        wire: s.custom<string | boolean>("stringBool", isStringBoolWire),
        domain: s.boolean(),
        decode: decodeStringBool,
        encode: (domain) => (domain ? "true" : "false"),
        stringifyWireDirect: (domain) => (domain ? '"true"' : '"false"'),
      }),
    ),
    jsonString<S extends AnySchema = Schema<JsonValue>>(
      inner?: S,
    ): Schema<InferOut<S>, string, IsEncodable<S>> {
      if (inner === undefined) {
        return getDefaultJsonString() as unknown as Schema<InferOut<S>, string, IsEncodable<S>>;
      }
      return builtin({
        name: "jsonString",
        builtin: "jsonString",
        wire: s.custom<string>("jsonString", isJsonStringWire),
        domain: inner as unknown as Schema<InferOut<S>, InferIn<S>, IsEncodable<S>>,
        decode: (wire) => JSON.parse(wire) as InferIn<S>,
        encode: (domain) => JSON.stringify(domain),
      }) as unknown as Schema<InferOut<S>, string, IsEncodable<S>>;
    },
  } as const;

  return { codecs, coerce } as const;
}

// Only this factory can opt a codec into a compiler intrinsic. Never trust
// a user-supplied property or second argument as a built-in identifier.
export function withCodecs(builders: SchemaBuilders) {
  const { codecs, coerce } = createCodecNamespaces(builders);
  function custom<Wire extends AnySchema, Domain extends AnySchema>(spec: CodecSpec<Wire, Domain>) {
    return builders.codec(spec);
  }
  return { ...builders, codec: Object.assign(custom, codecs), coerce } as const;
}
