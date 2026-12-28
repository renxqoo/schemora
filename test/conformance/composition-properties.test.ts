import { expect, test } from "bun:test";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import {
  fromJsonSchema,
  type EncodableSchema,
  type InferIn,
  type InferOut,
  s,
  toJsonSchema,
  type AnySchema,
  type Result,
} from "../../src/index.ts";
import {
  refDecode,
  refEncode,
  refIs,
  refStringify,
  refValidateStringify,
} from "../../src/ref/index.ts";
import { deepEqual } from "../../src/runtime/equality.ts";
import { compileAndLoadAot } from "./property-support.ts";

test("I4 / 14: omitting a defaulted field decodes undefined through every outer wrapper", async () => {
  const text = s
    .string()
    .default(() => " abc ")
    .trim()
    .transform(s.int(), (v) => v.length)
    .readonly();
  const even = s
    .int()
    .default(3)
    .refine((n) => n % 2 === 0, "even");
  const schemas = {
    Text: s.object({ k: text }),
    Repeated: s.object({ k: text.optional().optional() }),
    Even: s.object({ k: even }),
    Wide: s.object({
      k: even,
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i, s.int().optional()])),
    }),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [name, obj] of Object.entries(schemas)) {
      expect(obj.partial().decode({})).toEqual({ ok: true, value: {} });
      expect(toJsonSchema(obj, { side: "domain" }).required).toEqual(["k"]);
      expect(toJsonSchema(obj).required).toBeUndefined();
      const field = name === "Text" || name === "Repeated" ? text : even;
      const decode = mod["decode" + name] as (x: unknown) => Result<unknown>;
      for (const input of [{}, { k: undefined }, { k: 4 }, { k: "  abc " }, { k: 5 }]) {
        const r = field.decode(input.k);
        const expected: Result<{ k: number }> = r.ok
          ? { ok: true, value: { k: r.value } }
          : {
              ok: false,
              issues: r.issues.map((issue) => ({ ...issue, path: ["k", ...issue.path] })),
            };
        expect(obj.decode(input)).toEqual(expected);
        expect(decode(input)).toEqual(expected);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I12 / 7,8: callback failures stay inside every Result boundary", async () => {
  const boom = (): never => {
    throw new Error("boom");
  };
  const schemas = {
    Custom: s.custom("test", (_): _ is number => boom()),
    Refine: s.int().refine(boom, "boom"),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [name, field] of Object.entries(schemas)) {
      for (const x of [-1, 0, 1]) {
        expect(field.is(x)).toBe(false);
        expect((mod["is" + name] as (x: unknown) => boolean)(x)).toBe(false);
        const failure = field.decode(x);
        expect(failure).toMatchObject({ ok: false, issues: [{ path: [], code: "custom" }] });
        if (failure.ok) throw Error("expected failure");
        expect(field.encode(x)).toEqual(failure);
        expect(field.validateStringify(x)).toEqual(failure);
        for (const method of ["decode", "encode", "validateStringify"]) {
          expect((mod[method + name] as (x: unknown) => unknown)(x)).toEqual(failure);
        }
      }
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 6: string intrinsics guard their output type in both engines", async () => {
  const schemas = {
    Trim: s.string().trim(),
    Upper: s.string().toUpperCase(),
    Lower: s.string().toLowerCase(),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [name, field] of Object.entries(schemas)) {
      for (const x of [null, undefined, 0, false, [], {}, "", "abc", " A "]) {
        const valid = typeof x === "string";
        expect(field.is(x)).toBe(valid);
        expect((mod["is" + name] as (x: unknown) => boolean)(x)).toBe(valid);
        expect(field.validateStringify(x).ok).toBe(valid);
        expect((mod["validateStringify" + name] as (x: unknown) => Result<string>)(x).ok).toBe(
          valid,
        );
      }
    }
  } finally {
    await cleanup();
  }
});

test("I5 / 13: checked serialization returns JSON or an issue for non-JSON domain values", async () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cases: [string, AnySchema, unknown, string | undefined][] = [
    ["Bare", s.bigint(), 1n, undefined],
    ["Cycle", s.unknown(), cyclic, undefined],
    ["Inf", s.literal(Infinity), Infinity, "null"],
    ["Enum", s.enum(["a", -Infinity]), -Infinity, "null"],
    ["Coerce", s.coerce.number({ finite: false }), Infinity, undefined],
    ["NumberString", s.codec.numberString({ finite: false }), -Infinity, undefined],
    [
      "Throw",
      s.codec({
        name: "bad",
        domain: s.string(),
        wire: s.string(),
        decode: String,
        encode: () => {
          throw Error("bad");
        },
      }),
      "x",
      undefined,
    ],
    [
      "WrongWire",
      s.codec({ name: "id", domain: s.string(), wire: s.uuid(), decode: String, encode: String }),
      'a"b',
      undefined,
    ],
  ];
  const { mod, cleanup } = await compileAndLoadAot(
    Object.fromEntries(cases.map(([key, schema]) => [key, schema])),
  );
  try {
    for (const [name, field, x, expected] of cases) {
      const result = refValidateStringify(field, x);
      const compiled = (mod["validateStringify" + name] as (x: unknown) => Result<string>)(x);
      for (const r of [result, compiled]) {
        expect(r.ok).toBe(expected !== undefined);
        if (r.ok) {
          expect(r.value).toBe(expected!);
          expect(JSON.parse(r.value)).toBeNull();
        } else expect(r.issues.length).toBeGreaterThan(0);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 3: AOT projects declared keys independently of batch size and key order", async () => {
  const Rows = s.array(s.object({ a: s.int(), b: s.int() }));
  const { mod, cleanup } = await compileAndLoadAot({ Rows });
  try {
    for (const n of [0, 1, 63, 64, 65, 128]) {
      const rows = Array.from({ length: n }, (_, i) => ({ b: -i, extra: i, a: i }));
      const expected = JSON.stringify(rows.map(({ a, b }) => ({ a, b })));
      expect(Rows.stringify(rows)).toBe(expected);
      expect((mod.stringifyRows as (v: unknown) => string)(rows)).toBe(expected);
      expect((mod.validateStringifyRows as (v: unknown) => unknown)(rows)).toEqual({
        ok: true,
        value: expected,
      });
    }
  } finally {
    await cleanup();
  }
});

test("I9 / H8.6: arrays with named own fields never satisfy object schemas", async () => {
  const Named = s.object({ a: s.int() });
  const { mod, cleanup } = await compileAndLoadAot({ Named });
  try {
    for (const len of [0, 1, 16]) {
      const value = Object.assign(
        Array.from({ length: len }, () => 0),
        { a: 42 },
      );
      expect(refIs(Named, value)).toBe(false);
      expect((mod.isNamed as (x: unknown) => boolean)(value)).toBe(false);
      expect((mod.decodeNamed as (x: unknown) => unknown)(value)).toEqual(Named.decode(value));
    }
  } finally {
    await cleanup();
  }
});

test("I13 / 12: failed Set and Map candidates cannot change later equality or uniqueness", () => {
  const unique = s.array(s.unknown(), { unique: true });
  for (const cycle of [false, true]) {
    const make = (n: number) => {
      const obj: Record<string, unknown> = { n };
      if (cycle) obj.self = obj;
      return obj;
    };
    for (const n of [-1, 0, 1]) {
      const p = make(n),
        q = make(n + 1);
      const a = [{ u: p }, { u: p }],
        b = [{ u: q }, { u: p }];
      for (const wrap of [
        (xs: unknown[]) => new Set(xs),
        (xs: unknown[]) => new Map(xs.map((k) => [k, 0])),
        (xs: unknown[]) => new Map(xs.map((v) => [{}, v])),
      ]) {
        const x = wrap(a),
          y = wrap(b),
          z = wrap([...b].reverse());
        expect(deepEqual(y, z)).toBe(true);
        for (const other of [y, z]) {
          expect(deepEqual(x, other)).toBe(false);
          expect(deepEqual(other, x)).toBe(false);
          expect(unique.is([x, other])).toBe(true);
        }
      }
    }
  }
});

test("I7 / 17: a witness lost after schema evolution must be classified as breaking", () => {
  function lost(a: AnySchema, b: AnySchema, x: unknown) {
    expect(refDecode(a, x).ok).toBe(true);
    expect(refDecode(b, x).ok).toBe(false);
    expect(diffSchemas(a, b).compatible).toBe(false);
  }
  for (const mode of ["strip", "passthrough"] as const) {
    for (const key of ["k", "constructor", "__proto__"]) {
      for (const value of [s.string().optional(), s.string().default("")]) {
        lost(s.object({}, { extraKeys: mode }), s.object({ [key]: value }, { extraKeys: mode }), {
          [key]: 1,
        });
      }
    }
  }
  for (const n of [0, 1, 2]) {
    const unique = (v: number) => s.array(s.int().default(v), { unique: true });
    lost(unique(n), unique(n + 1), [undefined, n + 1]);
    const make = (decode: (v: string) => number) =>
      s.codec({ name: "v", wire: s.string(), domain: s.int(), decode, encode: String });
    lost(
      make(Number),
      make(() => NaN),
      String(n),
    );
    lost(s.literal(BigInt(n)), s.enum([n]), BigInt(n));
    const xor = (min: number) => s.xor([s.array(s.int(), { min }), s.array(s.int(), { max: n })]);
    lost(
      xor(n + 1),
      xor(n),
      Array.from({ length: n }, () => 1),
    );
  }
});

test("I1 / 5,6,9: discriminators cannot skip transformations or checks and codec conditions use wire inputs", async () => {
  const schemas = {
    Refined: s.union([
      s.object({ k: s.literal("x").refine(() => false, "denied") }),
      s.object({ k: s.literal("b") }),
    ]),
    Changed: s.union([
      s.object({ k: s.literal("x").transform(s.string(), () => "X") }),
      s.object({ k: s.literal("b") }),
    ]),
    Converted: s.union([
      s.object({
        k: s.codec({
          name: "case",
          wire: s.literal("x"),
          domain: s.literal("X"),
          decode: () => "X" as const,
          encode: () => "x" as const,
        }),
      }),
      s.object({ k: s.literal("b") }),
    ]),
    Branch: s.array(s.when(s.codec.intString(), { then: s.int(), else: s.string() })),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [name, field] of Object.entries(schemas)) {
      for (const x of [{ k: "x" }, { k: "X" }, { k: "b" }, { k: 1 }, {}, ["3"], [5], ["no"], []]) {
        expect((mod["is" + name] as (x: unknown) => boolean)(x)).toBe(refIs(field, x));
        expect((mod["decode" + name] as (x: unknown) => unknown)(x)).toEqual(refDecode(field, x));
      }
    }
  } finally {
    await cleanup();
  }
});

test("I5 / 13: a one-way sibling cannot change a nested JSON codec's wire format", async () => {
  const Row = s.object({
    name: s.string().trim(),
    payload: s.codec.jsonString(s.object({ value: s.codec.intString() })),
  });
  const { mod, cleanup } = await compileAndLoadAot({ Row });
  try {
    for (const n of [-3, 0, 7, Number.MAX_SAFE_INTEGER]) {
      const wire = { name: "test", payload: JSON.stringify({ value: String(n) }) };
      const domain = Row.parse(wire);
      expect((mod.stringifyRow as (x: unknown) => string)(domain)).toBe(JSON.stringify(wire));
      expect(Row.stringify(domain)).toBe(JSON.stringify(wire));
    }
  } finally {
    await cleanup();
  }
});

test("I10 / 19: JSON schema round trips keep annotations and independent string/number constraints", () => {
  const meta = { id: "urn:test", title: "t", description: "demo", examples: [0], deprecated: true };
  const fields = [
    s.literal(0),
    s.enum(["a", "b"]),
    s.unknown(),
    s.string().nullable(),
    s.union([s.string(), s.int()]),
    s.safeInt(),
    s.safeInt({ min: -1 }),
    s.string({ pattern: /^a$/i }),
    s.string({ startsWith: "a.", endsWith: "$", includes: "[" }),
    s.record(s.string({ startsWith: "a." }), s.int()),
  ];
  for (const field of fields) {
    const rt = fromJsonSchema(toJsonSchema(field.meta(meta)), { validateFormats: true });
    expect(rt.__ir.meta).toEqual(meta);
    for (const x of [
      0,
      1,
      -2,
      1e20,
      Number.MAX_SAFE_INTEGER,
      "A",
      "a",
      "a.[$",
      "ab[$",
      "a.[x",
      null,
      { "a.": 1 },
      { az: 1 },
    ]) {
      expect(refIs(rt, x)).toBe(refIs(field, x));
    }
  }
  for (const format of ["constructor", "toString", "__proto__"]) {
    expect(() => fromJsonSchema({ type: "string", format }, { validateFormats: true })).toThrow(
      /Unsupported format/,
    );
  }
});

test("I15 / 1: sticky patterns always start at zero without mutating the supplied RegExp", async () => {
  for (const pattern of [/a/y, /a/my, /a/gy, /a/g]) {
    pattern.lastIndex = 2;
    const Field = s.string({ pattern });
    const { mod, cleanup } = await compileAndLoadAot({ Field });
    try {
      for (const x of ["a", "ba", "a\na", "\na", "", "aa"]) {
        const expected = new RegExp(pattern).test(x);
        expect(Field.is(x)).toBe(expected);
        expect((mod.isField as (v: unknown) => boolean)(x)).toBe(expected);
        expect(pattern.lastIndex).toBe(2);
      }
    } finally {
      await cleanup();
    }
  }
});

test("I1 / 3,4: property presence and generated string constants are independent of spelling", async () => {
  const keys = ["cmd", "__proto__", "toString", "constructor", "a.b", "", "return false;"];
  const words = ["return false;", "return _FAIL;", "a\\\nb", "__proto__", "x\u2028y", "'\"", "$&"];
  const schemas = Object.fromEntries(
    keys.map((key, i) => [
      "Entry" + i,
      s.object({ [key]: s.literal(words[i]!), suffix: s.string({ startsWith: words[i]! }) }),
    ]),
  );
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [i, k] of keys.entries()) {
      const own = { [k]: words[i], suffix: words[i] + "!" };
      const inherited = Object.create(own) as Record<string, unknown>;
      Object.defineProperty(inherited, "__proto__", { value: Object.prototype });
      inherited.suffix = own.suffix;
      for (const [obj, ok] of [
        [own, true],
        [inherited, false],
        [{ ...own, suffix: "wrong" }, false],
      ] as const) {
        const ref = schemas["Entry" + i]!.decode(obj);
        expect(ref.ok).toBe(ok);
        expect((mod["isEntry" + i] as (x: unknown) => boolean)(obj)).toBe(ok);
        expect((mod["decodeEntry" + i] as (x: unknown) => unknown)(obj)).toEqual(ref);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 5,6,11: fallback identity survives union dispatch and uniqueness uses normalized values", async () => {
  const values = [-0, NaN, Infinity, -Infinity, Symbol("test")];
  const fields: Record<string, AnySchema> = {
    Unique: s.array(s.string().trim().toLowerCase(), { unique: true }),
  };
  for (const [i, v] of values.entries()) {
    for (const [j, f] of [v, () => v].entries()) {
      fields[`Default${i}x${j}`] = s.union([s.boolean(), s.unknown().default(f)]);
      fields[`Catch${i}x${j}`] = s.union([
        s.boolean(),
        s
          .unknown()
          .refine(() => false)
          .catch(f),
      ]);
    }
  }
  const { mod, cleanup } = await compileAndLoadAot(fields);
  try {
    for (const [name, schema] of Object.entries(fields)) {
      const decode = mod["decode" + name] as (x: unknown) => Result<unknown>;
      if (name === "Unique") {
        for (const a of ["abc", "x", "a b", "É", ""]) {
          for (const b of [" " + a, a.toUpperCase(), a + "!"]) {
            const ref = refDecode(schema, [a, b]);
            expect(ref.ok).toBe(a.toLowerCase() !== b.trim().toLowerCase());
            expect(decode([a, b])).toEqual(ref);
          }
        }
      } else {
        const v = values[Number(name.match(/\d/)![0])];
        const x = name.startsWith("Default") ? undefined : "bad";
        for (const result of [refDecode(schema, x), decode(x)])
          expect(result.ok && Object.is(result.value, v)).toBe(true);
        expect(decode(false)).toEqual({ ok: true, value: false });
      }
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 6: projection, defaults and key normalization preserve declared output size bounds", async () => {
  const key = s.string().trim();
  const schemas = {
    SetKeys: s.set(key, { min: 2 }),
    MapKeys: s.map(key, s.int(), { min: 2 }),
    RecordKeys: s.record(key, s.int(), { minProps: 2 }),
    Strip: s.object({ a: s.int() }, { minProps: 2 }),
    Default: s.object({ a: s.int().default(1), b: s.int().optional() }, { maxProps: 1 }),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const name of Object.keys(schemas) as (keyof typeof schemas)[]) {
      const schema = schemas[name];
      for (const k of ["a ", " a", "  a  ", "b", " c"]) {
        const obj = { a: 1, [k]: 2 };
        const x =
          name === "SetKeys"
            ? new Set(Object.keys(obj))
            : name === "MapKeys"
              ? new Map(Object.entries(obj))
              : name === "Default"
                ? { b: 1 }
                : obj;
        const valid = name !== "Strip" && name !== "Default" && k.trim() !== "a";
        const ref = schema.decode(x);
        expect({ name, k, ok: ref.ok }).toEqual({ name, k, ok: valid });
        if (ref.ok) expect(schema.is(ref.value)).toBe(true);
        else
          expect(ref.issues).toMatchObject([
            { path: [], code: name === "Default" ? "too_big" : "too_small" },
          ]);
        expect((mod["decode" + name] as (x: unknown) => unknown)(x)).toEqual(ref);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 8,13: JSON codec failures and tuple length errors preserve the reference issue", async () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const cases: [string, EncodableSchema, unknown[]][] = [
    ["Json", s.codec.jsonString(s.unknown()), [1n, cycle, undefined, Symbol("x")]],
    ["Fixed", s.tuple([s.int(), s.int()]), [[], [1], [1, 2, 3]]],
    ["Rest", s.tuple([s.int(), s.int()], s.string()), [[], [1]]],
  ];
  const { mod, cleanup } = await compileAndLoadAot(
    Object.fromEntries(cases.map(([n, s]) => [n, s])),
  );
  try {
    for (const [name, schema, inputs] of cases)
      for (const x of inputs) {
        const expected = refEncode(schema, x);
        expect(expected.ok).toBe(false);
        expect((mod["encode" + name] as (x: unknown) => unknown)(x)).toEqual(expected);
      }
  } finally {
    await cleanup();
  }
});

test("I2 / 5,7,8: throwing fallback factories report the field path only when needed", async () => {
  const boom = (): never => {
    throw new Error("fallback failed");
  };
  const schemas = {
    Missing: s.object({ id: s.int().default(boom) }),
    Invalid: s.object({ id: s.int().catch(boom) }),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [name, schema] of Object.entries(schemas)) {
      const decode = mod["decode" + name] as (x: unknown) => unknown;
      for (const id of [0, 1, 2]) {
        expect(decode({ id })).toEqual({ ok: true, value: { id } });
        expect(schema.decode({ id })).toEqual({ ok: true, value: { id } });
      }
      const inputs =
        name === "Missing" ? [{}, { id: undefined }] : [{ id: "x" }, { id: null }, { id: false }];
      const failure = {
        ok: false,
        issues: [{ code: "custom", path: ["id"], message: "fallback failed" }],
      } as const;
      for (const x of inputs) {
        expect(schema.decode(x)).toEqual(failure);
        expect(decode(x)).toEqual(failure);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I2: a predicate changing between validation and diagnostic replay cannot produce empty issues", async () => {
  let calls = 0;
  const Flicker = s.int().refine(() => ++calls % 2 === 0, "alternating");
  const { mod, cleanup } = await compileAndLoadAot({ Flicker });
  try {
    for (const name of ["decode", "encode", "validateStringify"]) {
      for (const value of [-1, 0, 1]) {
        calls = 0;
        const result = (mod[name + "Flicker"] as (v: unknown) => Result<unknown>)(value);
        expect(!result.ok && result.issues.length > 0).toBe(true);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I3 / 2: generated serializers escape fallback strings outside the inner pattern", async () => {
  const fields: Record<string, AnySchema> = {};
  const values = ['a"b', "a\\b", "\u0000", "\ud800", "a\nb"];
  for (const [i, v] of values.entries()) {
    fields["Static" + i] = s.uuid().default(v);
    fields["Factory" + i] = s.uuid().default(() => v);
    fields["Catch" + i] = s.uuid().catch(v);
  }
  const { mod, cleanup } = await compileAndLoadAot(fields);
  try {
    for (const [name, field] of Object.entries(fields)) {
      const result = refDecode(field, undefined);
      if (!result.ok) throw Error("Expected a fallback value");
      expect((mod["stringify" + name] as (v: unknown) => string)(result.value)).toBe(
        JSON.stringify(result.value),
      );
      expect(
        (mod["validateStringify" + name] as (v: unknown) => Result<string>)(result.value).ok,
      ).toBe(false);
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 6,13: uniqueness and minimum size use the converted date keys on encode", async () => {
  const day = s.codec.isoDate();
  const fields = {
    Dates: s.array(day, { unique: true }),
    DaySet: s.set(day, { min: 2 }),
    Lookup: s.map(day, s.int(), { min: 2 }),
  };
  const { mod, cleanup } = await compileAndLoadAot(fields);
  try {
    for (const offset of [1, 60_000, 86_399_999, 86_400_000, 172_800_000]) {
      const pair = [new Date(0), new Date(offset)];
      const rows = [
        ["Dates", fields.Dates.encode(pair), pair],
        ["DaySet", fields.DaySet.encode(new Set(pair)), new Set(pair)],
        [
          "Lookup",
          fields.Lookup.encode(new Map(pair.map((v, i) => [v, i]))),
          new Map(pair.map((v, i) => [v, i])),
        ],
      ] as const;
      for (const [name, ref, value] of rows) {
        expect(ref.ok).toBe(offset >= 86_400_000);
        expect((mod["encode" + name] as (x: unknown) => unknown)(value)).toEqual(ref);
      }
    }
  } finally {
    await cleanup();
  }
});

test("I1 / 14: exhaustive three-key presence model for projection, defaults and size limits", async () => {
  const entries = [];
  for (const extraKeys of ["strip", "passthrough", "reject"] as const)
    for (let minProps = 0; minProps <= 3; minProps++)
      for (let maxProps = minProps; maxProps <= 3; maxProps++) {
        const schema = s.object(
          { a: s.int().default(1), b: s.int().optional() },
          { extraKeys, minProps, maxProps },
        );
        entries.push({ name: "K" + entries.length, schema, extraKeys, minProps, maxProps });
      }
  const { mod, cleanup } = await compileAndLoadAot(
    Object.fromEntries(entries.map((e) => [e.name, e.schema])),
  );
  try {
    for (const { name, schema, extraKeys, minProps, maxProps } of entries) {
      const inRange = (size: number) => minProps <= size && size <= maxProps;
      // Base-three digits represent absent, enumerable and hidden own properties.
      for (let state = 0; state < 27; state++) {
        const input: Record<string, number> = {};
        const a = state % 3,
          b = Math.floor(state / 3) % 3,
          c = Math.floor(state / 9);
        for (const [key, presence] of Object.entries({ a, b, c }))
          if (presence) Object.defineProperty(input, key, { value: 2, enumerable: presence === 1 });
        const output = {
          a: a ? 2 : 1,
          ...(b ? { b: 2 } : {}),
          ...(c === 1 && extraKeys === "passthrough" ? { c: 2 } : {}),
        };
        for (const method of ["decode", "encode"] as const) {
          const valid =
            (method === "decode" || a !== 0) &&
            (extraKeys !== "reject" || c !== 1) &&
            inRange(Object.keys(input).length) &&
            inRange(Object.keys(output).length);
          const run = schema[method] as (x: unknown) => Result<unknown>;
          const ref = run(input);
          expect(ref.ok).toBe(valid);
          if (ref.ok) {
            expect(ref.value).toEqual(output);
            expect(Object.keys(ref.value as object).sort()).toEqual(Object.keys(output));
          }
          expect((mod[method + name] as (v: unknown) => unknown)(input)).toEqual(ref);
        }
      }
    }
  } finally {
    await cleanup();
  }
});

test("I4 / 14: a default survives optional wrappers in the public input and output types", () => {
  const schema = s.object({ id: s.int().default(1).optional().readonly().optional() });
  const empty: InferIn<typeof schema> = {};
  const decoded: InferOut<typeof schema> = schema.parse(empty);
  const id: number = decoded.id;
  expect(id).toBe(1);
  const parser = s.compile(schema, { methods: ["parse"] });
  const keys: Record<Exclude<keyof typeof parser, "~types">, true> = {
    mode: true,
    parse: true,
    decode: true,
    "~standard": true,
  };
  expect(Object.keys(parser).sort()).toEqual(Object.keys(keys).sort());
});

test("I5: date-only encoding preserves the UTC day, including when instant equality fails", () => {
  const day = s.codec.isoDate();
  for (const start of [-86_400_000, 0, 86_400_000]) {
    for (const offset of [0, 1, 3_600_000, 86_399_999]) {
      const date = new Date(start + offset);
      const wire = day.encode(date);
      if (!wire.ok) throw Error("Expected a valid date");
      const restored = day.parse(wire.value);
      expect(restored.getTime()).toBe(start);
      expect(restored.getTime() === date.getTime()).toBe(offset === 0);
    }
  }
});

test("I1: enum membership uses strict equality across every fast-plan size", async () => {
  for (let n = 0; n <= 5; n++) {
    const values: [number, ...number[]] = [NaN, ...Array.from({ length: n }, (_, i) => i)];
    const Choice = s.enum(values);
    const { mod, cleanup } = await compileAndLoadAot({ Choice });
    try {
      for (const x of [NaN, -0, 0, 1, 2, 3, 4, 5, Infinity]) {
        const member = values.some((v) => v === x);
        expect(Choice.is(x)).toBe(member);
        expect(refIs(Choice, x, {})).toBe(member);
        expect((mod.isChoice as (v: unknown) => boolean)(x)).toBe(member);
        for (const method of ["decode", "encode", "validateStringify"] as const) {
          const result = Choice[method](x);
          expect(result.ok).toBe(member);
          expect((mod[method + "Choice"] as (v: unknown) => unknown)(x)).toEqual(result);
        }
      }
    } finally {
      await cleanup();
    }
  }
});

test("I12: user callbacks are invoked without a receiver in every execution mode", async () => {
  function bare(this: void, n: number) {
    return this === undefined ? n : -1;
  }
  const fields = {
    Check: s.int().refine(function (this: void) {
      return this === undefined;
    }),
    Convert: s.int().transform(s.int(), bare),
    Round: s.codec({ name: "bare", wire: s.int(), domain: s.int(), decode: bare, encode: bare }),
  };
  const { mod, cleanup } = await compileAndLoadAot(fields);
  try {
    for (const [name, field] of Object.entries(fields))
      for (const n of [0, 1, 7]) {
        for (const op of ["decode", "encode", "validateStringify"] as const) {
          const run = field[op];
          if (!run) continue;
          const want = { ok: true, value: op === "validateStringify" ? String(n) : n };
          expect<unknown>(run(n)).toEqual(want);
          expect((mod[op + name] as (x: number) => unknown)(n)).toEqual(want);
        }
      }
  } finally {
    await cleanup();
  }
});

test("I1: numeric discriminators use the same JSON projection as their literal", async () => {
  for (const tag of [Infinity, -Infinity, 0, 5]) {
    const Event = s.object({ k: s.literal(tag) }).or(s.object({ k: s.literal(1) }));
    const { mod, cleanup } = await compileAndLoadAot({ Event });
    try {
      for (const k of [tag, 1])
        for (const run of [
          Event.validateStringify,
          mod.validateStringifyEvent as typeof Event.validateStringify,
        ])
          expect(run({ k })).toEqual({ ok: true, value: JSON.stringify({ k }) });
    } finally {
      await cleanup();
    }
  }
});

test("I6: recursive unions cannot fall back to raw JSON after exceeding maxDepth", async () => {
  for (const maxDepth of [1, 2, 4]) {
    const schemas = {
      Union: s.recursive<unknown>((self) => s.array(self).or(s.int())),
      Xor: s.recursive<unknown>((self) => s.xor([s.int(), s.array(self)])),
    };
    const { mod, cleanup } = await compileAndLoadAot(schemas, { maxDepth });
    try {
      for (const [name, schema] of Object.entries(schemas)) {
        let value: unknown = 0;
        for (let depth = 1; depth <= maxDepth + 1; depth++) {
          for (const run of [
            () => refStringify(schema, value, { maxDepth }),
            () => (mod["stringify" + name] as (x: unknown) => string)(value),
          ]) {
            if (depth <= maxDepth) expect(run()).toBe(JSON.stringify(value));
            else expect(run).toThrow(RangeError);
          }
          value = [value];
        }
      }
    } finally {
      await cleanup();
    }
  }
});

test("I7: widening a child can invalidate an enclosing conversion", () => {
  const lost = (before: AnySchema, after: AnySchema, value: unknown) => {
    expect(refDecode(before, value).ok).toBe(true);
    expect(refDecode(after, value).ok).toBe(false);
    expect(diffSchemas(before, after).compatible).toBe(false);
  };
  const opts = { extraKeys: "reject", maxProps: 1 } as const;
  const order = (row: object) => Object.keys(row)[0] === "a";
  for (const n of [0, 1, 2]) {
    lost(s.object({ a: s.int() }, opts), s.object({ a: s.int(), b: s.int().default(n) }, opts), {
      a: n,
    });
    lost(s.unknown().array({ unique: true }), s.unknown().default(n).array({ unique: true }), [
      n,
      undefined,
    ]);
    lost(
      s.object({ a: s.int(), b: s.int() }).refine(order),
      s.object({ b: s.int(), a: s.int() }).refine(order),
      { a: n, b: n },
    );
    const make = (min: number) =>
      s.string({ min }).trim().catch("fallback").array({ unique: true });
    const word = "x".repeat(n + 1);
    lost(make(n + 2), make(n + 1), [word, " " + word]);
  }
  const a = s.string(),
    b = s.codec.intString();
  lost(a.or(b).array({ unique: true }), b.or(a).array({ unique: true }), ["0", "-0"]);
  expect(diffSchemas(a.or(s.int()), s.int().or(a)).compatible).toBe(true);
});

test("I24: encoding diagnostics follow encode edges independently of LLM projection", () => {
  for (const field of [
    s.when(s.string().trim(), { then: s.string(), else: s.int() }),
    s.codec.jsonString(s.string().trim()),
    s.string().trim(),
  ]) {
    for (const llm of [true, false])
      for (const checkEncodable of [true, false]) {
        const report = auditSchema(s.object({ payload: field }), { llm, checkEncodable });
        expect(report.infos.filter((f) => f.code === "non_encodable").map((f) => f.path)).toEqual(
          checkEncodable && field.encode === undefined ? ["payload"] : [],
        );
      }
  }
});

test("numeric and date bounds reject NaN before planning", () => {
  for (const k of ["min", "max", "exclusiveMin", "exclusiveMax"]) {
    const opts = { [k]: NaN };
    for (const build of [s.number, s.int, s.safeInt]) expect(() => build(opts)).toThrow(RangeError);
    expect(() => s.codec.numberString(opts)).toThrow(RangeError);
    expect(() => s.coerce.int(opts)).toThrow(RangeError);
  }
  for (const k of ["min", "max"]) {
    const opts = { [k]: new Date(NaN) };
    expect(() => s.date(opts)).toThrow(RangeError);
    expect(() => s.codec.isoDate(opts)).toThrow(RangeError);
    expect(() => s.codec.isoDateTime(opts)).toThrow(RangeError);
    expect(() => s.coerce.date(opts)).toThrow(RangeError);
  }
});

test("I42: compatible object changes preserve every accepted presence mask", () => {
  const inputs = Array.from({ length: 8 }, (_, mask) =>
    Object.fromEntries(
      ["a", "b", "extra"].flatMap((key, i) => (mask & (1 << i) ? [[key, i]] : [])),
    ),
  );
  const schemas = [];
  for (const extraKeys of ["strip", "reject", "passthrough"] as const)
    for (const maxProps of [1, 2, 3])
      for (const a of [s.int().optional(), s.int().default(1)])
        for (const shape of [
          { a },
          { a, b: s.unknown().optional() },
          { a, b: s.int().default(2) },
        ]) {
          const schema = s.object(shape, { extraKeys, maxProps });
          const accepted = inputs.map((row) => schema.decode(row).ok);
          const info = {
            extraKeys,
            maxProps,
            a: a.__ir.kind,
            b: "b" in shape ? shape.b.__ir.kind : "absent",
          };
          schemas.push({ schema, accepted, info });
        }
  let compatible = 0;
  for (const before of schemas)
    for (const after of schemas) {
      if (!diffSchemas(before.schema, after.schema).compatible) continue;
      compatible++;
      for (const [i, ok] of before.accepted.entries()) {
        if (!ok) continue;
        expect(
          after.accepted[i],
          JSON.stringify({ before: before.info, after: after.info, input: inputs[i] }),
        ).toBe(true);
      }
    }
  expect(compatible).toBeGreaterThan(schemas.length);
});

test("I42: fallback factories can remove an accepted input by throwing", () => {
  const fail = (): never => {
    throw Error("unavailable");
  };
  for (const [before, after, row] of [
    [s.unknown(), s.unknown().default(fail), undefined],
    [s.object({}).strict(), s.object({ a: s.int().default(fail) }).strict(), {}],
    [s.object({}), s.object({ a: s.int().catch(fail).optional() }), { a: false }],
  ] as const) {
    expect(before.decode(row).ok).toBe(true);
    expect(after.decode(row).ok).toBe(false);
    expect(diffSchemas(before, after).compatible).toBe(false);
  }
});

test("I9 / I12: required field refinements never run on inherited keys or array containers", async () => {
  let calls = 0;
  const checked = s.string().refine((v) => {
    calls++;
    return v.length > 0;
  }, "non-empty");
  const Single = s.object({ a: checked });
  const Quad = s.object({ a: checked, b: s.int(), c: s.int(), d: s.int() });
  const Tagged = s.discriminatedUnion("kind", [
    s.object({ kind: s.literal("a"), a: checked, b: s.int() }),
    s.object({ kind: s.literal("b"), a: s.int(), b: s.int() }),
  ]);
  const { mod, cleanup } = await compileAndLoadAot({ Single, Quad, Tagged });
  try {
    const inheritedSingle: unknown = Object.create({ a: "inherited" });
    const arraySingle: unknown = Object.assign([], { a: "attached" });
    const inheritedQuad: unknown = Object.create({ a: "inherited", b: 1, c: 2, d: 3 });
    const arrayQuad: unknown = Object.assign([], { a: "attached", b: 1, c: 2, d: 3 });
    const inheritedTagged: unknown = Object.create({ kind: "a", a: "inherited", b: 1 });
    const arrayTagged: unknown = Object.assign([], { kind: "a", a: "attached", b: 1 });
    const cases: [string, typeof Single | typeof Quad | typeof Tagged, unknown][] = [
      ["Single", Single, inheritedSingle],
      ["Single", Single, arraySingle],
      ["Quad", Quad, inheritedQuad],
      ["Quad", Quad, arrayQuad],
      ["Tagged", Tagged, inheritedTagged],
      ["Tagged", Tagged, arrayTagged],
    ];
    for (const [name, schema, input] of cases) {
      calls = 0;
      expect(schema.is(input)).toBe(false);
      expect(calls).toBe(0);
      expect(schema.decode(input).ok).toBe(false);
      expect(calls).toBe(0);
      expect((mod["is" + name] as (v: unknown) => boolean)(input)).toBe(false);
      expect(calls).toBe(0);
      expect((mod["decode" + name] as (v: unknown) => Result<unknown>)(input).ok).toBe(false);
      expect(calls).toBe(0);
    }
  } finally {
    await cleanup();
  }
});
