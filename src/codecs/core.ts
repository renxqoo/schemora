import type { SchemaBuilders, CodecSpec } from "../ir/builders.ts";
import type {
  AnySchema,
  BigIntOptions,
  DateOptions,
  InferIn,
  InferOut,
  IsEncodable,
  JsonValue,
  NumberOptions,
  Schema,
  StringOptions,
} from "../ir/nodes.ts";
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

function isJsonStringWire(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
}

// Scientific-notation-safe numeric wire pattern for arbitrary finite numbers;
// integer strings are restricted to lossless safe integers (no silent precision loss or 1e+21).
const NUMBER_STRING_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const INT_STRING_RE = /^-?(?:0|[1-9]\d*)$/;

export function createCodecNamespaces(s: SchemaBuilders) {
  function builtin<Wire extends AnySchema, Domain extends AnySchema>(
    spec: CodecSpec<Wire, Domain> & { readonly builtin: import("../ir/nodes.ts").BuiltinCodecId },
  ) {
    return s.codec(spec, spec.builtin);
  }
  function makeIsoDateTime(opts?: DateOptions): Schema<Date, string, true> {
    return builtin({
      name: "isoDateTime",
      builtin: "isoDateTime",
      wire: s.string({ format: "iso-datetime" }),
      domain: s.date(clampIsoDateOptions(opts)),
      decode: (wire) => new Date(wire),
      encode: (domain) => domain.toISOString(),
      stringifyWireDirect: (domain) => '"' + domain.toISOString() + '"',
    });
  }

  function makeIsoDate(opts?: DateOptions): Schema<Date, string, true> {
    return builtin({
      name: "isoDate",
      builtin: "isoDate",
      wire: s.string({ format: "iso-date" }),
      domain: s.date(clampIsoDateOptions(opts)),
      decode: (wire) => new Date(`${wire}T00:00:00.000Z`),
      encode: (domain) => domain.toISOString().slice(0, 10),
      stringifyWireDirect: (domain) => '"' + domain.toISOString().slice(0, 10) + '"',
    });
  }

  function makeNumberString(opts?: NumberOptions): Schema<number, string, true> {
    return builtin({
      name: "numberString",
      builtin: "numberString",
      wire: s.string({ pattern: NUMBER_STRING_RE }),
      domain: s.number({ ...opts, finite: true }),
      decode: (wire) => Number(wire),
      encode: (domain) => String(domain),
      stringifyWireDirect: (domain) => '"' + String(domain) + '"',
    });
  }

  function makeIntString(
    opts?: Omit<NumberOptions, "int" | "safeInt">,
  ): Schema<number, string, true> {
    return builtin({
      name: "intString",
      builtin: "intString",
      wire: s.string({ pattern: INT_STRING_RE }),
      domain: s.safeInt(opts),
      decode: (wire) => Number(wire),
      encode: (domain) => String(domain),
      stringifyWireDirect: (domain) => '"' + String(domain) + '"',
    });
  }

  function makeBigIntString(opts?: BigIntOptions): Schema<bigint, string, true> {
    return builtin({
      name: "bigintString",
      builtin: "bigintString",
      wire: s.string({ pattern: /^-?\d+$/ }),
      domain: s.bigint(opts),
      decode: (wire) => BigInt(wire),
      encode: (domain) => domain.toString(),
      stringifyWireDirect: (domain) => '"' + domain.toString() + '"',
    });
  }

  function makeStringBool(): Schema<boolean, string | boolean, true> {
    return builtin({
      name: "stringBool",
      builtin: "stringBool",
      wire: s.custom<string | boolean>("stringBool", isStringBoolWire),
      domain: s.boolean(),
      decode: decodeStringBool,
      encode: (domain) => (domain ? "true" : "false"),
      stringifyWireDirect: (domain) => (domain ? '"true"' : '"false"'),
    });
  }

  function makeCoerceInt(opts?: Omit<NumberOptions, "int">): Schema<number, number | string, true> {
    return builtin({
      name: "coerceInt",
      builtin: "coerceInt",
      wire: s.custom<number | string>("coerceInt", isCoerceIntWire),
      domain: s.int(opts),
      decode: decodeCoerceNumber,
      encode: (domain) => domain,
      stringifyWireDirect: (domain) => "" + domain,
    });
  }

  function makeCoerceNumber(opts?: NumberOptions): Schema<number, number | string, true> {
    return builtin({
      name: "coerceNumber",
      builtin: "coerceNumber",
      wire: s.custom<number | string>("coerceNumber", isCoerceNumberWire),
      domain: s.number({ ...opts, finite: true }),
      decode: decodeCoerceNumber,
      encode: (domain) => domain,
      stringifyWireDirect: (domain) => "" + domain,
    });
  }

  function makeCoerceBigInt(opts?: BigIntOptions): Schema<bigint, bigint | number | string, true> {
    return builtin({
      name: "coerceBigInt",
      builtin: "coerceBigInt",
      wire: s.custom<bigint | number | string>("coerceBigInt", isCoerceBigIntWire),
      domain: s.bigint(opts),
      decode: decodeCoerceBigInt,
      encode: (domain) => domain.toString(),
      stringifyWireDirect: (domain) => '"' + domain.toString() + '"',
    });
  }

  function makeCoerceBoolean(): Schema<boolean, boolean | number | string, true> {
    return builtin({
      name: "coerceBoolean",
      builtin: "coerceBoolean",
      wire: s.custom<boolean | number | string>("coerceBoolean", isCoerceBoolWire),
      domain: s.boolean(),
      decode: decodeCoerceBool,
      encode: (domain) => domain,
      stringifyWireDirect: (domain) => (domain ? "true" : "false"),
    });
  }

  function makeCoerceDate(opts?: DateOptions): Schema<Date, Date | number | string, true> {
    return builtin({
      name: "coerceDate",
      builtin: "coerceDate",
      wire: s.custom<Date | number | string>("coerceDate", isCoerceDateWire),
      domain: s.date(opts),
      decode: decodeCoerceDate,
      encode: (domain) => domain.toISOString(),
      stringifyWireDirect: (domain) => '"' + domain.toISOString() + '"',
    });
  }

  function makeCoerceString(
    opts?: StringOptions,
  ): Schema<string, string | number | boolean | bigint, true> {
    return builtin({
      name: "coerceString",
      builtin: "coerceString",
      wire: s.custom<string | number | boolean | bigint>("coerceString", isCoerceStringWire),
      domain: s.string(opts),
      decode: (wire) => String(wire),
      encode: (domain) => domain,
    });
  }

  // Lazy singletons — allocated only if actually called (100% tree-shakeable!)
  let defaultIsoDateTime: Schema<Date, string, true> | undefined;
  let defaultIsoDate: Schema<Date, string, true> | undefined;
  let defaultNumberString: Schema<number, string, true> | undefined;
  let defaultIntString: Schema<number, string, true> | undefined;
  let defaultBigIntString: Schema<bigint, string, true> | undefined;
  let defaultStringBool: Schema<boolean, string | boolean, true> | undefined;
  let defaultJsonString: Schema<JsonValue, string, true> | undefined;
  let defaultCoerceInt: Schema<number, number | string, true> | undefined;
  let defaultCoerceNumber: Schema<number, number | string, true> | undefined;
  let defaultCoerceBigInt: Schema<bigint, bigint | number | string, true> | undefined;
  let defaultCoerceBoolean: Schema<boolean, boolean | number | string, true> | undefined;
  let defaultCoerceDate: Schema<Date, Date | number | string, true> | undefined;
  let defaultCoerceString: Schema<string, string | number | boolean | bigint, true> | undefined;

  const coerce = {
    int(opts?: Omit<NumberOptions, "int">): Schema<number, number | string, true> {
      return opts === undefined ? (defaultCoerceInt ??= makeCoerceInt()) : makeCoerceInt(opts);
    },
    number(opts?: NumberOptions): Schema<number, number | string, true> {
      return opts === undefined
        ? (defaultCoerceNumber ??= makeCoerceNumber())
        : makeCoerceNumber(opts);
    },
    bigint(opts?: BigIntOptions): Schema<bigint, bigint | number | string, true> {
      return opts === undefined
        ? (defaultCoerceBigInt ??= makeCoerceBigInt())
        : makeCoerceBigInt(opts);
    },
    boolean(): Schema<boolean, boolean | number | string, true> {
      return (defaultCoerceBoolean ??= makeCoerceBoolean());
    },
    date(opts?: DateOptions): Schema<Date, Date | number | string, true> {
      return opts === undefined ? (defaultCoerceDate ??= makeCoerceDate()) : makeCoerceDate(opts);
    },
    string(opts?: StringOptions): Schema<string, string | number | boolean | bigint, true> {
      return opts === undefined
        ? (defaultCoerceString ??= makeCoerceString())
        : makeCoerceString(opts);
    },
  } as const;

  const codecs = {
    isoDateTime(opts?: DateOptions): Schema<Date, string, true> {
      return opts === undefined
        ? (defaultIsoDateTime ??= makeIsoDateTime())
        : makeIsoDateTime(opts);
    },
    isoDate(opts?: DateOptions): Schema<Date, string, true> {
      return opts === undefined ? (defaultIsoDate ??= makeIsoDate()) : makeIsoDate(opts);
    },
    numberString(opts?: NumberOptions): Schema<number, string, true> {
      return opts === undefined
        ? (defaultNumberString ??= makeNumberString())
        : makeNumberString(opts);
    },
    intString(opts?: Omit<NumberOptions, "int">): Schema<number, string, true> {
      return opts === undefined ? (defaultIntString ??= makeIntString()) : makeIntString(opts);
    },
    bigintString(opts?: BigIntOptions): Schema<bigint, string, true> {
      return opts === undefined
        ? (defaultBigIntString ??= makeBigIntString())
        : makeBigIntString(opts);
    },
    stringBool(): Schema<boolean, string | boolean, true> {
      return (defaultStringBool ??= makeStringBool());
    },
    jsonString<S extends AnySchema = Schema<JsonValue>>(
      inner?: S,
    ): Schema<InferOut<S>, string, IsEncodable<S>> {
      if (inner === undefined) {
        defaultJsonString ??= builtin({
          name: "jsonString",
          builtin: "jsonString",
          wire: s.custom<string>("jsonString", isJsonStringWire),
          domain: s.json(),
          decode: (wire) => JSON.parse(wire) as JsonValue,
          encode: (domain) => JSON.stringify(domain),
        });
        return defaultJsonString as unknown as Schema<InferOut<S>, string, IsEncodable<S>>;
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
