import { expect, test } from "bun:test";
import {
  s,
  fromJsonSchema,
  ValidationError,
  type AnySchema,
  type Result,
  type ObjectShape,
} from "../../src/index.ts";
import {
  BUILTIN_CODEC_PROJECTIONS,
  getBuiltinCodecPatternName,
  isCustomWireBuiltin,
} from "../../src/ir/builtin-codecs.ts";
import type { BuiltinCodecId } from "../../src/ir/ast.ts";
import { compileAndLoadAot } from "./property-support.ts";

type Run = (x: unknown) => Result<unknown>;
async function contracts<S extends Record<string, AnySchema>>(
  schemas: S,
  verify: (call: (name: keyof S & string, method: string, x: unknown) => unknown) => void,
) {
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    verify((name, method, x) => (mod[method + name] as Run)(x));
  } finally {
    await cleanup();
  }
}

test("nested intersections preserve both projections at every shared key and array position", async () => {
  for (const key of ["item", "__proto__", "a.b", "0"]) {
    const a = s.object({ [key]: s.array(s.object({ n: s.codec.intString() })) });
    const b = s.object({ [key]: s.array(s.object({ id: s.string() })) });
    const Both = a.and(b);
    await contracts({ Both }, (call) => {
      for (let count = 0; count <= 5; count++) {
        const rows = Array.from({ length: count }, (_, i) => ({ n: i, id: "id" + i }));
        const domain = { [key]: rows };
        const wire = { [key]: rows.map(({ n, id }) => ({ n: String(n), id })) };
        for (const [method, x, res] of [
          ["decode", wire, domain],
          ["encode", domain, wire],
        ] as const) {
          const want = { ok: true, value: res } as const;
          expect<Result<unknown>>(
            method === "decode" ? Both.decode(x) : Both.encode(domain),
          ).toEqual(want);
          expect(call("Both", method, x)).toEqual(want);
        }
        for (const out of [
          Both.validateStringify(domain),
          call("Both", "validateStringify", domain) as Result<string>,
        ]) {
          expect(out.ok && JSON.parse(out.value)).toEqual(wire);
        }
      }
    });
  }
  const Same = s.instanceOf(Error).and(s.instanceOf(Error));
  await contracts({ Same }, (call) => {
    for (const item of [Error("a"), TypeError("b")]) {
      expect(Same.parse(item)).toBe(item);
      expect(call("Same", "parse", item)).toBe(item);
    }
  });
});

test("conflicting intersection conversions fail at the conflicting path", async () => {
  const Field = s.codec.intString().and(s.string());
  const Nested = s.object({ rows: s.array(s.object({ n: Field })) });
  const Shared = s
    .object({ rows: s.array(s.object({ n: s.codec.intString() })) })
    .and(s.object({ rows: s.array(s.object({ n: s.string() })) }));
  await contracts({ Nested, Shared }, (call) => {
    for (let i = 0; i < 6; i++) {
      const input = { rows: [{ n: String(i) }] };
      for (const name of ["Nested", "Shared"] as const) {
        const r = { Nested, Shared }[name].decode(input);
        expect(r).toMatchObject({
          ok: false,
          issues: [{ path: ["rows", 0, "n"], code: "custom" }],
        });
        expect(call(name, "decode", input)).toEqual(r);
      }
    }
  });
});

test("object construction order is observable to callbacks and JSON codecs", async () => {
  const schemas: Record<string, ReturnType<typeof s.object>> = {};
  for (const extraKeys of ["strip", "reject", "passthrough"] as const)
    for (const count of [1, 2, 3, 4, 6]) {
      const fields: [string, AnySchema][] = [];
      for (let i = 0; i < count; i++)
        fields.push([i === 0 ? "__proto__" : "x" + i, s.int().optional()], ["b" + i, s.int()]);
      const props: ObjectShape = Object.fromEntries(fields);
      schemas[extraKeys + count] = s.object(props, { extraKeys });
    }
  await contracts(schemas, (call) => {
    for (const [name, field] of Object.entries(schemas)) {
      const count = Number(name.slice(-1));
      for (let mask = 0; mask < 1 << count; mask++) {
        const keys = Array.from({ length: count }, (_, i) => [
          ...((mask >> i) & 1 ? [i === 0 ? "__proto__" : "x" + i] : []),
          "b" + i,
        ]).flat();
        const v = Object.fromEntries(keys.map((k, i) => [k, i] as const).reverse());
        for (const method of ["decode", "encode"] as const) {
          for (const r of [field[method]!(v), call(name, method, v) as Result<object>])
            expect(r.ok && Object.keys(r.value)).toEqual(keys);
        }
      }
    }
  });
  const Guard = s
    .object({ a: s.int().optional(), b: s.int() })
    .refine((o) => Object.keys(o)[0] === "a");
  await contracts({ Guard }, (call) => {
    for (const v of [{ a: 1, b: 2 }, { b: 2 }, { b: 1, a: 0 }]) {
      expect(call("Guard", "decode", v)).toEqual(Guard.decode(v));
      expect(Guard.decode(v).ok).toBe("a" in v);
    }
  });
});

test("builtin names and extra metadata cannot replace custom codec behavior", async () => {
  const spec = {
    name: "offset",
    builtin: "numberString" as const,
    wire: s.string(),
    domain: s.int(),
    decode: (v: string) => Number(v) + 5,
    encode: (n: number) => String(n - 5),
  };
  const Custom = s.codec(spec);
  await contracts({ Custom }, (call) => {
    for (let i = -15; i <= 15; i++) {
      const raw = String(i);
      expect(call("Custom", "decode", raw)).toEqual({ ok: true, value: i + 5 });
      expect(Custom.parse(raw)).toBe(i + 5);
      expect(call("Custom", "encode", i + 5)).toEqual({ ok: true, value: raw });
      expect(call("Custom", "validateStringify", i + 5)).toEqual({
        ok: true,
        value: JSON.stringify(raw),
      });
    }
  });
});

test("record key codecs round trip through checked JSON including escaped and reserved keys", async () => {
  const Prefix = s.codec({
    name: "prefix",
    wire: s.string({ startsWith: "k_" }),
    domain: s.string(),
    decode: (v) => v.slice(2),
    encode: (v) => "k_" + v,
  });
  const Dict = s.record(Prefix, s.codec.intString());
  await contracts({ Dict }, (call) => {
    for (const key of ["x", "__proto__", "", '"', "a.b", "\n", "中文", "constructor"]) {
      const value = { [key]: 3 };
      const wire = { ["k_" + key]: "3" };
      expect(Dict.encode(value)).toEqual({ ok: true, value: wire });
      expect(Dict.parse(wire)).toEqual(value);
      const expected = { ok: true, value: JSON.stringify(wire) } as const;
      expect(Dict.validateStringify(value)).toEqual(expected);
      expect(call("Dict", "validateStringify", value)).toEqual(expected);
    }
  });
});

test("checked bigint errors and parser error paths are independent of execution mode", async () => {
  const Big = s.bigint();
  const Nested = s.object({ rows: s.array(s.object({ "x.y": Big })) });
  await contracts({ Big, Nested }, (call) => {
    for (const n of [0n, 2n, -23n]) {
      expect(call("Big", "validateStringify", n)).toEqual(Big.validateStringify(n));
      const data = { rows: [{ "x.y": n }] };
      expect(call("Nested", "validateStringify", data)).toEqual(Nested.validateStringify(data));
      for (const parse of [
        (x: unknown) => Nested.parse(x),
        (x: unknown) => call("Nested", "parse", x),
      ]) {
        try {
          parse({ rows: [{ "x.y": Number(n) }] });
          throw Error("parsed invalid input");
        } catch (error) {
          expect(error).toBeInstanceOf(ValidationError);
          expect((error as Error).message).toContain('rows[0]["x.y"]');
        }
      }
    }
  });
});

test("direct and compiled schemas expose the same callable operations", () => {
  for (const input of [
    s.string(),
    s.string().trim(),
    s.object({ trimmed: s.string().trim() }),
    s.object({ trimmed: s.string().trim() }).omit(["trimmed"]),
  ]) {
    expect(typeof input.encode).toBe(typeof s.compile(input).encode);
    const { decode } = input;
    for (const v of [null, " hi ", {}, { trimmed: " hi " }])
      expect(decode(v)).toEqual(input.decode(v));
  }
  const { int, uuid, email } = s;
  for (const f of [int, uuid, email]) expect(f().is(null)).toBe(false);
});

test("imported schemas can be executed directly through every public method", async () => {
  const Imported = fromJsonSchema({ type: "integer", minimum: 1 });
  await contracts({ Imported }, (call) => {
    for (const n of [0, 1, 2, 3.5, null, "1"]) {
      for (const method of ["is", "decode", "encode", "validateStringify"] as const)
        expect(call("Imported", method, n)).toEqual(Imported[method](n));
      expect(Imported.is(n)).toBe(n === 1 || n === 2);
    }
  });
});

test("custom transform only narrows valid outputs", async () => {
  const Length = s.string().transform(s.int(), (v) => v.length);
  await contracts({ Length }, (call) => {
    for (const val of [false, {}, null, "hi", 1, 2]) {
      expect(Length.is(val)).toBe(typeof val === "number");
      expect(call("Length", "is", val)).toBe(typeof val === "number");
    }
  });
});

test("codec callbacks exchange decoded wire values and the domain schema's inputs", async () => {
  const Offset = s.codec({
    name: "offset",
    wire: s.codec.intString(),
    domain: s.codec.intString(),
    decode: (value) => String(value + 2),
    encode: (text) => Number(text) - 2,
  });
  await contracts({ Offset }, (call) => {
    for (let n = -25; n <= 25; n++) {
      const wire = String(n);
      expect(Offset.parse(wire)).toBe(n + 2);
      expect(Offset.encode(n + 2)).toEqual({ ok: true, value: wire });
      expect(call("Offset", "decode", wire)).toEqual(Offset.decode(wire));
      expect(call("Offset", "encode", n + 2)).toEqual(Offset.encode(n + 2));
      expect(Offset.stringify(n + 2)).toBe(JSON.stringify(wire));
      expect(call("Offset", "validateStringify", n + 2)).toEqual({
        ok: true,
        value: JSON.stringify(wire),
      });
    }
  });
});

test("transform output validation participates in decoding, guards, serialization and projections", async () => {
  const converter = (v: string) => v.length;
  const Lower = s.string().transform(s.int({ min: 2 }), converter);
  const Upper = s.string().transform(s.int({ max: 3 }), converter);
  const Pair = s.object({ lo: Lower, hi: Upper });
  const Codec = s.int().transform(s.codec.intString(), String);
  const Deferred = s.string().transform(
    s.int().refine((x) => x % 2 === 0, "even"),
    converter,
  );
  expect(Lower.toJsonSchema()).toMatchObject({ type: "string" });
  expect(Lower.toJsonSchema({ side: "domain" })).toMatchObject({ type: "integer", minimum: 2 });
  await contracts({ Pair, Codec, Deferred }, (call) => {
    for (let n = 0; n < 8; n++) {
      const v = "x".repeat(n),
        args = { lo: v, hi: v };
      const ref = Pair.decode(args);
      expect(ref.ok).toBe(n >= 2 && n <= 3);
      expect(call("Pair", "decode", args)).toEqual(ref);
      expect(call("Pair", "is", { lo: n, hi: n })).toBe(ref.ok);
      expect(Deferred.decode(v).ok).toBe(n % 2 === 0);
      expect(call("Deferred", "decode", v)).toEqual(Deferred.decode(v));
      expect(Codec.decode(n)).toEqual({ ok: true, value: n });
      expect(call("Codec", "decode", n)).toEqual(Codec.decode(n));
      const expected = { ok: true, value: JSON.stringify(String(n)) } as const;
      expect(Codec.validateStringify(n)).toEqual(expected);
      expect(call("Codec", "validateStringify", n)).toEqual(expected);
    }
  });
});

test("replacing or dropping the last one-way field restores both types and runtime encoding", async () => {
  const item = s.object({ x: s.string().trim(), n: s.codec.intString() });
  const cases = {
    Omit: item.omit(["x"]),
    Pick: item.pick(["n"]),
    Extend: item.extend({ x: s.int() }),
    Merge: item.merge(s.object({ x: s.int() })),
  };
  expect(item.encode).toBeUndefined();
  await contracts(cases, (call) => {
    for (const [name, field] of Object.entries(cases))
      for (const n of [-1, 0, 1]) {
        const withX = name === "Merge" || name === "Extend";
        const expected = withX ? { x: n, n: String(n) } : { n: String(n) };
        const args = { x: n, n };
        expect(field.encode(args)).toEqual({ ok: true, value: expected });
        expect(call(name as keyof typeof cases, "encode", args)).toEqual({
          ok: true,
          value: expected,
        });
      }
  });
});

test("sparse records, async checks and selected decoders preserve missing keys and failed paths", async () => {
  const { asyncSchema } = await import("../../src/async/index.ts");
  const data = s.record(s.enum(["x", "y"]), s.int());
  const Compiled = s.compile(data, { methods: ["decode"] });
  for (const source of [data, Compiled]) {
    let runs = 0;
    const checked = asyncSchema(source)
      .refine(
        ({ x }) => {
          runs++;
          return Promise.resolve(x !== undefined);
        },
        { message: "missing x", path: ["x"] },
      )
      .transform(s.int(), ({ x }) => Promise.resolve(x ?? -1));
    for (const v of [null, 1, { x: "never" }, { y: null }])
      expect<Result<unknown>>(await checked.decode(v)).toEqual(data.decode(v));
    expect(runs).toBe(0);
    for (const v of [{}, { y: 2 }]) {
      const item = data.parse(v);
      expect(item.x).toBeUndefined();
      expect(await checked.decode(v)).toEqual({
        ok: false,
        issues: [{ code: "custom", path: ["x"], message: "missing x" }],
      });
      expect(await checked["~standard"].validate(v)).toEqual({
        issues: [{ path: ["x"], message: "missing x" }],
      });
    }
    for (const n of [0, 1, -9]) expect(await checked.parse({ x: n })).toBe(n);
  }
});

test("narrow string outputs accept fluent transforms in both engines", async () => {
  const Trim = s.literal(" ab ").trim();
  const Upper = s.enum(["a", "b", "ß"]).toUpperCase();
  const Lower = s.string().brand("name").toLowerCase();
  await contracts({ Trim, Upper, Lower }, (call) => {
    for (const value of [" ab ", "a", "b", "ß", "A", "Z", null, 1]) {
      for (const name of ["Trim", "Upper", "Lower"] as const) {
        const schema = { Trim, Upper, Lower }[name];
        const expected = schema.decode(value);
        expect(call(name, "decode", value)).toEqual(expected);
        if (expected.ok) expect(call(name, "is", expected.value)).toBe(true);
      }
    }
  });
});

test("normalizing record keys cannot silently overwrite values in either direction or JSON", async () => {
  const key = s.codec({
    name: "lower",
    wire: s.string(),
    domain: s.string(),
    decode: (value) => value.toLowerCase(),
    encode: (value) => value.toLowerCase(),
  });
  const Dict = s.record(key, s.int());
  const Pair = s.record(key, s.int(), { minProps: 2 });
  await contracts({ Dict, Pair }, (call) => {
    for (const name of ["Dict", "Pair"] as const) {
      const schema = { Dict, Pair }[name];
      for (const first of ["A", "__PROTO__", "Constructor", 'X"', "Ä"]) {
        for (const other of [first.toLowerCase(), first + "!"]) {
          for (const input of [
            { [first]: 1, [other]: 2 },
            { [other]: 2, [first]: 1 },
          ]) {
            const collision = first.toLowerCase() === other.toLowerCase();
            for (const method of ["encode", "decode", "validateStringify"] as const) {
              const result = schema[method](input);
              expect(result.ok).toBe(!collision);
              expect(call(name, method, input)).toEqual(result);
            }
            if (collision) {
              expect(() => schema.stringify(input)).toThrow();
              expect(() => call(name, "stringify", input)).toThrow();
            } else {
              const encoded = schema.encode(input);
              expect(JSON.parse(schema.stringify(input))).toEqual(encoded.ok && encoded.value);
            }
          }
        }
      }
    }
  });
});

test("I26: a nested codec cannot serialize the original input after a failed projection", async () => {
  const day = s.codec.isoDate();
  const domain = s.object({ days: day.array({ unique: true }) });
  const Json = s.codec.jsonString(domain);
  const Custom = s.codec({
    name: "packed",
    wire: s.string(),
    domain,
    decode: (text) => JSON.parse(text) as { days: string[] },
    encode: (row) => JSON.stringify(row),
  });
  await contracts({ Json, Custom }, (call) => {
    for (const name of ["Json", "Custom"] as const)
      for (const offset of [1, 86_399_999, 86_400_000, 86_400_001]) {
        const schema = { Json, Custom }[name];
        const row = { days: [new Date(0), new Date(offset)], extra: "strip me" };
        const ok = offset >= 86_400_000;
        const wire = JSON.stringify({ days: ["1970-01-01", "1970-01-02"] });
        expect(schema.is(row)).toBe(true);
        expect(schema.encode(row).ok).toBe(ok);
        for (const checked of [
          schema.validateStringify(row),
          call(name, "validateStringify", row) as Result<string>,
        ]) {
          expect(checked.ok).toBe(ok);
          if (checked.ok) expect(checked.value).toBe(JSON.stringify(wire));
          else expect(checked.issues[0]?.code).toBe("not_encodable");
        }
        for (const run of [() => schema.stringify(row), () => call(name, "stringify", row)]) {
          if (ok) expect(run()).toBe(JSON.stringify(wire));
          else expect(run).toThrow();
        }
      }
  });
});

test("I4: partial removes every stacked default through optional and transparent wrappers", async () => {
  const inner = s.int().default(1);
  const fields = [
    [inner.optional(), false],
    [inner.optional().readonly(), false],
    [inner.optional().refine((n) => n > 0), true],
  ] as const;
  for (const [field, positive] of fields) {
    const original = s.object({ x: field.default(2) });
    const Patch = original.partial();
    await contracts({ Patch }, (call) => {
      expect(original.parse({})).toEqual({ x: 2 });
      for (const row of [{}, { x: undefined }, { x: 0 }, { x: 3 }]) {
        const expected = s.object({ x: s.int().optional() }).decode(row);
        if (row.x === 0 && positive) {
          expect(Patch.decode(row).ok).toBe(false);
          expect((call("Patch", "decode", row) as Result<unknown>).ok).toBe(false);
        } else {
          expect(Patch.decode(row)).toEqual(expected);
          expect(call("Patch", "decode", row)).toEqual(expected);
        }
      }
    });
  }
});

test("tiered schema prototypes isolate string/object combinators, cache toJsonSchema, and enforce intString options", () => {
  const num = s.number();
  const str = s.string();
  const obj = s.object({ a: s.string() });

  // Prototype isolation
  expect("strict" in num).toBe(false);
  expect("trim" in num).toBe(false);
  expect("strict" in str).toBe(false);
  expect("trim" in str).toBe(true);
  expect("trim" in obj).toBe(false);
  expect("strict" in obj).toBe(true);
  expect("strict" in obj.optional()).toBe(false);
  expect("strict" in obj.nullable()).toBe(false);
  expect("trim" in str.nullable()).toBe(false);
  expect("trim" in str.undefinable()).toBe(false);

  // Wrapper chains preserve string/object prototypes where sound
  const describedStr = str.describe("x").trim();
  expect(describedStr.parse("  hi  ")).toBe("hi");
  const describedObj = obj.describe("x").strict();
  expect(describedObj.parse({ a: "ok" })).toEqual({ a: "ok" });
  expect(describedObj.decode({ a: "ok", extra: 1 }).ok).toBe(false);

  // Bound toJsonSchema getter is cached per schema instance
  expect(num.toJsonSchema).toBe(num.toJsonSchema);
  expect(str.toJsonSchema).toBe(str.toJsonSchema);
  expect(obj.toJsonSchema).toBe(obj.toJsonSchema);
  const { toJsonSchema: boundToJsonSchema } = obj;
  expect(boundToJsonSchema()).toEqual(obj.toJsonSchema());

  // Lazy singleton caching for built-in codecs
  expect(s.codec.intString()).toBe(s.codec.intString());
  expect(s.codec.intString({ min: 0 })).not.toBe(s.codec.intString());

  // Builtin codec projections stay in lockstep with custom-wire classification
  for (const id of Object.keys(BUILTIN_CODEC_PROJECTIONS) as BuiltinCodecId[]) {
    const proj = BUILTIN_CODEC_PROJECTIONS[id];
    const custom = isCustomWireBuiltin(id);
    expect(proj.wireTsType !== undefined).toBe(custom);
    expect(proj.wireJsonSchema !== undefined).toBe(custom);
    if (custom) {
      expect(getBuiltinCodecPatternName(id)).toBeUndefined();
      expect(proj.wireJsonSchema!()).not.toBe(proj.wireJsonSchema!());
    }
  }

  // Type-level contract: intString forbids `safeInt` and `int` options
  const checkInvalidIntStringOpts = () => {
    // @ts-expect-error safeInt is fixed on intString
    s.codec.intString({ safeInt: false });
    // @ts-expect-error int is fixed on intString
    s.codec.intString({ int: false });
  };
  expect(typeof checkInvalidIntStringOpts).toBe("function");
});
