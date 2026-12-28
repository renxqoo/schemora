import { test, expect } from "bun:test";
import {
  s,
  flattenIssues,
  treeifyIssues,
  formatIssues,
  formatPath,
  type Issue,
  type Result,
} from "../../src/index.ts";
import { asyncSchema } from "../../src/async/index.ts";
import { mergeIntersect } from "../../src/runtime/equality.ts";
import { compileFastStringify } from "../../src/ref/fast-plan/index.ts";
import { DEFAULT_MAX_DEPTH, refDecode, refIs, refStringify } from "../../src/ref/index.ts";
import { emitSchemaModule } from "../../src/compiler/codegen/emit.ts";
import { compileAndLoadAot } from "./property-support.ts";

type Run = (x: unknown) => Result<unknown>;
function deep(n: number, leaf: unknown, kind: number): unknown {
  let x = leaf;
  while (n-- > 0)
    x = kind === 1 ? [x] : kind === 2 ? new Set([x]) : kind === 3 ? new Map([[1, x]]) : { x };
  return x;
}
test("unique items compare deep plain data and ordered or unordered collections without stack growth", async () => {
  const Unique = s.array(s.unknown(), { unique: true });
  const { mod, cleanup } = await compileAndLoadAot({ Unique });
  try {
    for (const depth of [1, 12000])
      for (const kind of [0, 1, 2, 3])
        for (const leaf of [0, 1]) {
          const pair = [deep(depth, 0, kind), deep(depth, leaf, kind)];
          const valid = leaf === 1;
          for (const check of [Unique.is, mod.isUnique as (x: unknown) => boolean])
            expect(check(pair)).toBe(valid);
          for (const decode of [Unique.decode, mod.decodeUnique as Run]) {
            const r = decode(pair);
            expect(r.ok).toBe(valid);
            if (!r.ok) expect(r.issues).toEqual([{ path: [], code: "not_unique" }]);
          }
        }
  } finally {
    await cleanup();
  }
});
test("intersection joins preserve deep conflict paths, user keys and caller path", () => {
  for (const n of [0, 9, 15000])
    for (const k of [0, 1]) {
      const path = ["row"];
      const issues: Issue[] = [];
      const a = deep(n, { a: 1 }, k);
      const good = mergeIntersect(a, deep(n, { b: 2 }, k), path, issues);
      expect(good.ok).toBe(true);
      let result = good.value;
      for (let j = 0; j < n; j++) result = (result as Record<string, unknown>)[k ? 0 : "x"];
      expect(result).toEqual({ a: 1, b: 2 });
      expect(mergeIntersect(a, deep(n, { a: 2 }, k), path, issues).ok).toBe(false);
      expect(issues[0]?.path).toEqual([
        "row",
        ...new Array<string | number>(n).fill(k ? 0 : "x"),
        "a",
      ]);
      expect(path).toEqual(["row"]);
    }
});
test("a rejected union keeps every leaf diagnostic even past the argument limit", async () => {
  const Choice = s.union([s.array(s.int()), s.string()]);
  const { mod, cleanup } = await compileAndLoadAot({ Choice });
  try {
    for (const n of [1, 150000]) {
      const bad = Array(n).fill(false);
      for (const run of [Choice.decode, mod.decodeChoice as Run]) {
        const r = run(bad);
        expect(r.ok).toBeFalse();
        if (!r.ok) {
          expect(r.issues.length).toBe(n);
          expect(r.issues[0]?.path).toEqual([0]);
          expect(r.issues[n - 1]?.path).toEqual([n - 1]);
        }
      }
    }
  } finally {
    await cleanup();
  }
}, 20000);
test("a projection must be delivered to refinements before observing its keys or prototype", async () => {
  const schemas = {
    Array: s.array(s.unknown()).refine((x) => Object.hasOwn(x, 0)),
    Tuple: s.tuple([s.unknown()]).refine((x) => Object.hasOwn(x, 0)),
    Record: s
      .record(s.string(), s.unknown())
      .refine((x) => Object.getPrototypeOf(x) === Object.prototype),
  };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [key, schema] of Object.entries(schemas))
      for (const x of key === "Record"
        ? [Object.create(null), new Date(), new Map()]
        : [Array(1), [undefined]]) {
        const r = schema.decode(x);
        expect(r.ok).toBeTrue();
        expect((mod["decode" + key] as Run)(x)).toEqual(r);
        if (key !== "Record")
          expect(
            Object.hasOwn(((mod["decode" + key] as Run)(x) as { value: object }).value, 0),
          ).toBeTrue();
      }
  } finally {
    await cleanup();
  }
});
test("invalid top level JSON values never silently become null", async () => {
  const Json = s.codec.jsonString(s.unknown());
  const { mod, cleanup } = await compileAndLoadAot({ Json });
  try {
    for (const x of [undefined, Symbol("x"), () => false, 1n]) {
      const r = Json.validateStringify(x);
      expect(r.ok).toBeFalse();
      expect((mod.validateStringifyJson as Run)(x)).toEqual(r);
      for (const f of [Json.stringify, mod.stringifyJson as (x: unknown) => string])
        expect(() => f(x)).toThrow();
    }
  } finally {
    await cleanup();
  }
});
test("paths group only identical segments and never inherit absent form fields", () => {
  const paths = [
    ["0"],
    [0],
    ["rows", "0", "a"],
    ["rows", 0, "a"],
    ["rows[0].a"],
    ["a.b"],
    ["a", "b"],
    [""],
    ["__proto__"],
    ["constructor", "x"],
    [],
  ];
  const issues = paths.map((path, i): Issue => ({ path, code: "custom", message: String(i) }));
  const flat = flattenIssues([...issues, ...issues]);
  expect(flat.formErrors).toEqual(["10", "10"]);
  for (const [i, path] of paths.slice(0, -1).entries())
    expect(flat.fieldErrors[formatPath(path)]).toEqual([String(i), String(i)]);
  expect(Reflect.get(flat.fieldErrors, "toString") as unknown).toBeUndefined();
  const tree = treeifyIssues(issues);
  expect(tree.properties?.["0"]?.errors).toEqual(["0"]);
  expect(tree.items?.[0]?.errors).toEqual(["1"]);
});
test("required field messages survive wrappers and wide-object emission", async () => {
  for (const count of [1, 9, 10, 23]) {
    const form = s.object(
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          "f" + i,
          s.codec
            .intString({ message: "字段" + i })
            .nullable()
            .readonly(),
        ]),
      ),
    );
    const { mod, cleanup } = await compileAndLoadAot({ Form: form });
    try {
      for (const input of [{}, { f0: "x" }])
        for (const f of [
          form.decode,
          mod.decodeForm as Run,
          mod.encodeForm as Run,
          mod.validateStringifyForm as Run,
        ]) {
          const r = f(input);
          expect(r.ok).toBeFalse();
          if (!r.ok)
            expect(r.issues.map((i) => i.message)).toEqual(
              Array.from({ length: count }, (_, i) => "字段" + i),
            );
        }
    } finally {
      await cleanup();
    }
  }
});
test("form defaults explain constraints and never display internal patterns", async () => {
  const Form = s.object({
    email: s.email(),
    name: s.string({ min: 3 }),
    count: s.codec.intString(),
    age: s.coerce.int(),
    sku: s.string({ pattern: /^sku-/ }),
    qty: s.int({ min: 2 }),
  });
  const { mod, cleanup } = await compileAndLoadAot({ Form });
  try {
    for (const value of ["", "xx", "1.5"]) {
      const input = { email: value, name: "a", count: value, age: value, sku: value, qty: 1 };
      const r = Form.decode(input);
      expect((mod.decodeForm as Run)(input)).toEqual(r);
      if (r.ok) throw Error("expected invalid");
      expect(formatIssues(r.issues)).toEqual([
        "email must be a valid email address",
        "name must contain at least 3 characters",
        "count must be an integer",
        "age must be an integer",
        "sku has an invalid format",
        "qty must be at least 2",
      ]);
      expect(formatIssues(r.issues).join(" ")).not.toMatch(/sku-|\\d|custom validation|>=/);
    }
  } finally {
    await cleanup();
  }
});

test("duplicate enum values do not change the selected field or repeated errors", async () => {
  for (const value of ["a", 1, "__proto__"]) {
    const Color = s.enum([value, value, "b"]);
    const Item = s.union([
      s.object({ color: Color, first: s.string() }),
      s.object({ color: s.literal("other"), second: s.int() }),
    ]);
    const { mod, cleanup } = await compileAndLoadAot({ Color, Item });
    try {
      for (const x of [{}, { color: "unknown" }, { color: value }]) {
        const r = Item.decode(x);
        expect((mod.decodeItem as Run)(x)).toEqual(r);
        expect((mod.encodeItem as Run)(x)).toEqual(r);
        expect((mod.validateStringifyItem as Run)(x)).toEqual(r);
      }
      expect<unknown>(Color.decode(false)).toEqual((mod.decodeColor as Run)(false));
    } finally {
      await cleanup();
    }
  }
});
test("async field options are immutable across interleaved requests", async () => {
  for (const index of [0, 3, 42]) {
    const path: (string | number)[] = ["rows", index, "name"];
    const opts = { message: "not available", path };
    const field = asyncSchema(s.string()).refine(async () => {
      await Promise.resolve();
      return false;
    }, opts);
    const first = field.decode("a");
    path[1] = index + 1;
    opts.message = "changed";
    const r = await first;
    const next = await field.decode("b");
    path.length = 0;
    for (const result of [r, next])
      expect(result).toEqual({
        ok: false,
        issues: [{ code: "custom", message: "not available", path: ["rows", index, "name"] }],
      });
  }
});

test("shared callbacks retain each codec name on either conversion failure", async () => {
  const fail = (): never => {
    throw Object.setPrototypeOf(new Error("failed"), null);
  };
  const codec = (name: string) =>
    s.codec({ name, wire: s.string(), domain: s.string(), decode: fail, encode: fail });
  const Pair = s.object({ a: codec("first"), b: codec("second") });
  const { mod, cleanup } = await compileAndLoadAot({ Pair });
  try {
    expect(mod.mode).toBe("aot");
    for (const method of ["encode", "decode"] as const)
      for (const text of ["", "z"]) {
        const v = { a: text, b: text },
          r = Pair[method](v);
        expect((mod[method + "Pair"] as Run)(v)).toEqual(r);
        if (!r.ok)
          expect(r.issues.map((x) => x.message)).toEqual([
            "codec first " + method + " failed",
            "codec second " + method + " failed",
          ]);
      }
  } finally {
    await cleanup();
  }
});

test("cold runtimes enforce the same recursion and diagnostic limits in generated and direct calls", () => {
  for (const runtime of ["node", "bun"]) {
    const r = Bun.spawnSync([runtime, "test/fixtures/depth.mts"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  }
}, 30000);
test("watch mode releases old module graphs and reads current dependencies on each rebuild", () => {
  for (const runtime of ["node", "bun"]) {
    const r = Bun.spawnSync(
      [runtime, ...(runtime === "node" ? ["--expose-gc"] : []), "bench/rebuilds.ts"],
      { env: { ...process.env, BUILD_ROUNDS: "20" } },
    );
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  }
}, 30000);

test("declared non-enumerable fields never mask unexpected own enumerable keys", async () => {
  const base = s.object({ qty: s.int() });
  const Strict = base.strict(),
    Open = base.passthrough();
  const { mod, cleanup } = await compileAndLoadAot({ Strict, Open });
  try {
    for (const key of ["constructor", "trace", "__proto__", ""])
      for (const extra of [true, false]) {
        const row = Object.defineProperty(extra ? { [key]: true } : {}, "qty", {
          value: 4,
          enumerable: false,
        });
        const expected = { qty: 4, ...(extra ? { [key]: true } : {}) };
        for (const guard of [Strict.is, mod.isStrict as (x: unknown) => boolean])
          expect(guard(row)).toBe(!extra);
        for (const run of [
          Strict.decode,
          mod.decodeStrict as Run,
          mod.encodeStrict as Run,
          mod.validateStringifyStrict as Run,
        ]) {
          const r = run(row);
          expect(r.ok).toBe(!extra);
          if (!r.ok) expect(r.issues).toEqual([{ path: [key], code: "unrecognized_key" }]);
        }
        for (const run of [Open.decode, mod.decodeOpen as Run, mod.encodeOpen as Run])
          expect(run(row)).toEqual({ ok: true, value: expected });
      }
  } finally {
    await cleanup();
  }
});

test("all coercions identify the expected value without exposing codec names", async () => {
  const Form = s.object({
    boolean: s.coerce.boolean(),
    date: s.coerce.date(),
    text: s.coerce.string(),
    flag: s.codec.stringBool(),
    int: s.coerce.int(),
    big: s.coerce.bigint(),
    number: s.coerce.number(),
    json: s.codec.jsonString(),
  });
  const { mod, cleanup } = await compileAndLoadAot({ Form });
  try {
    for (const invalid of [{}, [], null]) {
      const input = Object.fromEntries(
        ["boolean", "date", "text", "flag", "int", "big", "number", "json"].map((k) => [
          k,
          invalid,
        ]),
      );
      const r = Form.decode(input);
      expect((mod.decodeForm as Run)(input)).toEqual(r);
      if (r.ok) throw Error("expected failure");
      expect(formatIssues(r.issues)).toEqual([
        "boolean must be a boolean",
        "date must be a valid date",
        "text must be text",
        "flag must be a boolean",
        "int must be an integer",
        "big must be an integer",
        "number must be a number",
        "json must be valid JSON",
      ]);
    }
  } finally {
    await cleanup();
  }
});

test("array projection keeps only dense elements, including empty and converted arrays", async () => {
  const schemas = { Values: s.int().array(), Rows: s.object({ n: s.int() }).array() };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const [name, schema] of Object.entries(schemas))
      for (const length of [0, 1, 5]) {
        const values = Array.from({ length }, (_, n) => (name === "Values" ? n : { n }));
        for (const input of [
          Object.assign([...values], { note: true, toJSON: () => "wrong" }),
          Object.setPrototypeOf([...values], null) as unknown[],
        ]) {
          for (const method of ["decode", "encode"] as const)
            for (const run of [schema[method] as Run, mod[method + name] as Run]) {
              const r = run(input);
              if (!r.ok) throw Error(JSON.stringify(r.issues));
              expect(Object.getPrototypeOf(r.value)).toBe(Array.prototype);
              expect(Reflect.ownKeys(r.value as object)).toEqual(Reflect.ownKeys(values));
              expect(JSON.stringify(r.value)).toBe(JSON.stringify(values));
            }
        }
      }
  } finally {
    await cleanup();
  }
});

test("I37: non-enumerable own keys do not exclude strict union alternatives", async () => {
  for (const key of ["a", "constructor", "__proto__"]) {
    const A = s.object({ [key]: s.string() }).strict();
    const B = s.object({ b: s.int() }).strict();
    const schemas = { AB: A.or(B), BA: B.or(A) };
    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      for (const [name, schema] of Object.entries(schemas))
        for (const enumerable of [false, true])
          for (const value of [0, "text"]) {
            const input = Object.defineProperty({ b: 1 }, key, { value, enumerable });
            expect((mod["is" + name] as (v: unknown) => boolean)(input)).toBe(!enumerable);
            for (const method of ["decode", "encode", "validateStringify"] as const) {
              const ref = (schema[method] as Run)(input);
              expect(ref.ok).toBe(!enumerable);
              expect((mod[method + name] as Run)(input)).toEqual(ref);
              if (ref.ok)
                expect(ref.value).toEqual(method === "validateStringify" ? '{"b":1}' : { b: 1 });
            }
          }
    } finally {
      await cleanup();
    }
  }
});

test("diagnostic replay cannot change nested conversions", () => {
  const outer = s.object({ bad: s.int() });
  const inner = s.array(s.coerce.int());
  for (const n of [-1, 0, 1]) {
    const observed: unknown[] = [];
    const result = outer.decode({
      get bad() {
        observed.push(inner.parse([String(n)]));
        return false;
      },
    });
    expect(result.ok).toBe(false);
    expect(observed.length).toBeGreaterThan(0);
    for (const row of observed) expect(row).toEqual([n]);
  }
});

test("projected size includes every materialized declared key on decode and encode", async () => {
  for (const extraKeys of ["strip", "reject", "passthrough"] as const) {
    const Row = s.object({ x: s.int(), y: s.int().optional() }, { extraKeys, maxProps: 1 });
    const { mod, cleanup } = await compileAndLoadAot({ Row });
    try {
      for (const enumerable of [false, true])
        for (const key of ["y", "extra", ""]) {
          const row = Object.defineProperty(key ? { [key]: 2 } : {}, "x", { value: 1, enumerable });
          const ok = !key || (key === "extra" && extraKeys === "strip" && !enumerable);
          for (const method of ["decode", "encode"] as const) {
            const result = (Row[method] as Run)(row);
            expect(result.ok).toBe(ok);
            expect((mod[method + "Row"] as Run)(row)).toEqual(result);
          }
        }
    } finally {
      await cleanup();
    }
  }
});

test("diagnostic replay checks projected child values even when their guards pass", async () => {
  const row = s.object({ x: s.int() }, { maxProps: 0 });
  const unique = s.object({ id: s.int() }).array({ unique: true });
  const schemas = { Rows: row.array(), Box: s.object({ row }), Unique: s.object({ rows: unique }) };
  const { mod, cleanup } = await compileAndLoadAot(schemas);
  try {
    for (const n of [-1, 0, 1]) {
      const hidden = Object.defineProperty({}, "x", { value: n });
      const cases = {
        Rows: [hidden],
        Box: { row: hidden },
        Unique: {
          rows: [
            { id: n, extra: 1 },
            { id: n, extra: 2 },
          ],
        },
      };
      for (const name of ["Rows", "Box", "Unique"] as const)
        for (const method of ["decode", "encode"] as const) {
          const ref = (schemas[name][method] as Run)(cases[name]);
          expect(ref.ok).toBe(false);
          if (!ref.ok)
            expect(ref.issues[0]?.path).toEqual([
              name === "Rows" ? 0 : name === "Box" ? "row" : "rows",
            ]);
          expect((mod[method + name] as Run)(cases[name])).toEqual(ref);
        }
    }
  } finally {
    await cleanup();
  }
});

test("checked serialization rejects non-string callback results before coercion", async () => {
  const direct = (v: unknown) => v as string;
  const Codec = s.codec({
    name: "unchecked",
    wire: s.unknown(),
    domain: s.unknown(),
    decode: (x) => x,
    encode: (x) => x,
    stringifyWireDirect: direct,
  });
  const { mod, cleanup } = await compileAndLoadAot({ Codec });
  try {
    for (const v of [null, false, 0, 1, ["1"], "false", "null"]) {
      const r = Codec.validateStringify(v);
      expect(r.ok).toBe(typeof v === "string");
      expect((mod.validateStringifyCodec as Run)(v)).toEqual(r);
    }
  } finally {
    await cleanup();
  }
});

test("passthrough cannot retain hidden serialization hooks when converting an object", async () => {
  const Row = s.object({ x: s.int() }).passthrough();
  const Json = s.codec.jsonString(Row);
  const { mod, cleanup } = await compileAndLoadAot({ Json });
  try {
    for (const x of [-1, 0, 1]) {
      const row = Object.defineProperty({ x, extra: true }, "toJSON", { value: () => "wrong" });
      const text = JSON.stringify({ x, extra: true });
      for (const run of [Json.encode, mod.encodeJson as typeof Json.encode])
        expect(run(row)).toEqual({ ok: true, value: text });
      for (const run of [Json.validateStringify, mod.validateStringifyJson as Run])
        expect(run(row)).toEqual({ ok: true, value: JSON.stringify(text) });
    }
  } finally {
    await cleanup();
  }
});

test("compileFastStringify hits codecs, nullable/undefinable, stringifyWireDirect, and generalized row arrays with Ref === AOT parity", async () => {
  const FastStringifyCodecs = s.object({
    intStr: s.codec.intString(),
    numStr: s.codec.numberString(),
    dt: s.codec.isoDateTime(),
    day: s.codec.isoDate(),
    big: s.codec.bigintString(),
    flagStr: s.codec.stringBool(),
    cInt: s.coerce.int(),
    cNum: s.coerce.number(),
    cBig: s.coerce.bigint(),
    cBool: s.coerce.boolean(),
    cDate: s.coerce.date(),
    cStr: s.coerce.string(),
    jObj: s.codec.jsonString(s.object({ k: s.codec.bigintString(), ok: s.boolean() })),
    direct: s.codec({
      name: "tagDirect",
      wire: s.string(),
      domain: s.string(),
      decode: (x) => x,
      encode: (x) => x,
      stringifyWireDirect: (v) => JSON.stringify(`tag:${v}`),
    }),
    nums: s.array(s.int()),
    maybe: s.string().nullable(),
    undef: s.int().undefinable(),
    ro: s.string().readonly(),
    pos: s.int().refine((n) => n > 0, "positive"),
  });

  // Fast-plan MUST compile FastStringifyCodecs directly (not fall back to null).
  expect(compileFastStringify(FastStringifyCodecs.__ir)).not.toBeNull();

  // Generalized array-of-object projection across non-5 arities (1, 2, 3, 7) and __proto__ safety
  const Rows1 = s.array(s.object({ a: s.int() }));
  const Rows3 = s.array(s.object({ id: s.string(), n: s.int(), ok: s.boolean() }));
  const Rows7 = s.array(
    s.object({
      f1: s.string(),
      f2: s.int(),
      f3: s.boolean(),
      f4: s.enum(["a", "b"] as const),
      f5: s.null(),
      f6: s.number(),
      f7: s.string(),
    }),
  );
  const RowsProto = s.array(s.object({ ["__proto__"]: s.string(), n: s.int() }));

  expect(compileFastStringify(Rows1.__ir)).not.toBeNull();
  expect(compileFastStringify(Rows3.__ir)).not.toBeNull();
  expect(compileFastStringify(Rows7.__ir)).not.toBeNull();
  expect(compileFastStringify(RowsProto.__ir)).not.toBeNull();

  // I3: default/catch wrapping escape-free format must NOT skip escaping
  const EscapedDefault = s.object({ id: s.uuid().default('a"b') });
  expect(compileFastStringify(EscapedDefault.__ir)).toBeNull();
  expect(JSON.parse(EscapedDefault.stringify({ id: 'a"b' }))).toEqual({ id: 'a"b' });

  const { mod, cleanup } = await compileAndLoadAot({
    FastStringifyCodecs,
    Rows1,
    Rows3,
    Rows7,
    RowsProto,
  });
  try {
    const sampleBase = {
      intStr: 42,
      numStr: 3.25,
      dt: new Date("2026-06-15T12:34:56.789Z"),
      day: new Date("2026-06-15T00:00:00.000Z"),
      big: 9007199254740993n,
      flagStr: true,
      cInt: 7,
      cNum: 1.5,
      cBig: 123n,
      cBool: false,
      cDate: new Date("2026-01-02T03:04:05.000Z"),
      cStr: 'hello"world',
      jObj: { k: 99n, ok: true },
      direct: "x",
      nums: [1, 2, 3],
      maybe: null,
      undef: undefined,
      ro: "fixed",
      pos: 9,
    };
    for (const sample of [sampleBase, { ...sampleBase, maybe: "present", undef: 11 }]) {
      const refStr = FastStringifyCodecs.stringify(sample);
      const aotStr = (mod.stringifyFastStringifyCodecs as (v: unknown) => string)(sample);
      expect(aotStr).toBe(refStr);
      expect(FastStringifyCodecs.validateStringify(sample)).toEqual({ ok: true, value: refStr });
      expect((mod.validateStringifyFastStringifyCodecs as Run)(sample)).toEqual({
        ok: true,
        value: refStr,
      });
    }

    // Generalized row arrays: strip extra fields and ignore hidden toJSON hooks
    const row3WithExtra = Object.defineProperty(
      { id: "r1", n: 2, ok: true, extra: "leak" },
      "toJSON",
      { value: () => "wrong" },
    );
    const refRows3 = Rows3.stringify([row3WithExtra]);
    expect(refRows3).toBe('[{"id":"r1","n":2,"ok":true}]');
    expect((mod.stringifyRows3 as (v: unknown) => string)([row3WithExtra])).toBe(refRows3);

    const row7 = { f1: "a", f2: 1, f3: false, f4: "b" as const, f5: null, f6: 2.5, f7: "z" };
    expect((mod.stringifyRows7 as (v: unknown) => string)([row7])).toBe(Rows7.stringify([row7]));

    const protoRow = Object.defineProperty({ n: 5 }, "__proto__", {
      value: "safe",
      enumerable: true,
    }) as { ["__proto__"]: string; n: number };
    const refProto = RowsProto.stringify([protoRow]);
    expect(refProto).toBe('[{"__proto__":"safe","n":5}]');
    expect((mod.stringifyRowsProto as (v: unknown) => string)([protoRow])).toBe(refProto);
  } finally {
    await cleanup();
  }
});

test("fast-plan preserves optional-before-required callback order and respects RefOptions validation", () => {
  const order: string[] = [];
  const Ordered = s.object({
    opt: s
      .int()
      .refine((n) => {
        order.push("opt");
        return n > 0;
      })
      .optional(),
    req: s.int().refine((n) => {
      order.push("req");
      return n > 0;
    }),
  });

  expect(refIs(Ordered, { opt: 1, req: 2 })).toBe(true);
  expect(order).toEqual(["opt", "req"]);

  order.length = 0;
  expect(refIs(Ordered, { opt: 1, req: "bad" })).toBe(false);
  expect(order).toEqual(["opt"]);

  // Passing opts on non-recursive schemas still works and validates maxDepth
  const Simple = s.object({ a: s.int() });
  expect(refIs(Simple, { a: 1 }, {})).toBe(true);
  expect(refIs(Simple, { a: 1 }, { maxDepth: DEFAULT_MAX_DEPTH })).toBe(true);
  expect(refDecode(Simple, { a: 1 }, { maxDepth: 4 })).toEqual({ ok: true, value: { a: 1 } });
  expect(refStringify(Simple, { a: 1 }, { maxDepth: 4 })).toBe('{"a":1}');
  for (const bad of [0, -1, Number.NaN, 1.5]) {
    expect(() => refIs(Simple, { a: 1 }, { maxDepth: bad })).toThrow(RangeError);
    expect(() => refDecode(Simple, { a: 1 }, { maxDepth: bad })).toThrow(RangeError);
  }
});

test("validateStringify reports domain diagnostics for transforms and codecs with Ref === AOT parity", async () => {
  const Trimmed = s.object({ name: s.string().trim(), age: s.int() });
  const CustomTr = s.object({
    len: s.string().transform(s.int({ min: 1 }), (v) => v.length),
    age: s.int(),
  });
  let encodeCalls = 0;
  const GuardedCodec = s.codec({
    name: "guarded",
    wire: s.string(),
    domain: s.int({ min: 0 }),
    decode: (w) => Number(w),
    encode: (d) => {
      encodeCalls++;
      return String(d);
    },
  });
  const WithCodec = s.object({
    id: s.codec.intString({ min: 1 }),
    custom: GuardedCodec,
    age: s.int(),
  });

  const { mod, cleanup } = await compileAndLoadAot({ Trimmed, CustomTr, WithCodec });
  try {
    // (a) Valid transform field + invalid sibling: only sibling error, never not_encodable
    const badAge = { name: "ok", age: "bad" };
    const refBadAge = Trimmed.validateStringify(badAge);
    const aotBadAge = (mod.validateStringifyTrimmed as Run)(badAge);
    expect(refBadAge).toEqual({
      ok: false,
      issues: [{ path: ["age"], code: "invalid_type", expected: "number", received: "string" }],
    });
    expect(aotBadAge).toEqual(refBadAge);

    // (b) Invalid transform output value: reports invalid_type against node.output, not not_encodable
    const badName = { name: 123, age: 5 };
    const refBadName = Trimmed.validateStringify(badName);
    const aotBadName = (mod.validateStringifyTrimmed as Run)(badName);
    expect(refBadName).toEqual({
      ok: false,
      issues: [{ path: ["name"], code: "invalid_type", expected: "string", received: "number" }],
    });
    expect(aotBadName).toEqual(refBadName);

    // Custom transform validates node.output constraints on domain failure
    const badCustomTr = { len: 0, age: 5 };
    const refCustomTr = CustomTr.validateStringify(badCustomTr);
    const aotCustomTr = (mod.validateStringifyCustomTr as Run)(badCustomTr);
    expect(refCustomTr).toEqual({
      ok: false,
      issues: [{ path: ["len"], code: "too_small", expected: ">= 1" }],
    });
    expect(aotCustomTr).toEqual(refCustomTr);

    // (c) Codec + another failing field: validates node.domain without invoking codec.encode
    for (const input of [
      { id: 10, custom: 5, age: "bad" },
      { id: 0, custom: -1, age: "bad" },
      { id: "wrong", custom: 5, age: 1 },
    ]) {
      encodeCalls = 0;
      const refRes = WithCodec.validateStringify(input);
      expect(encodeCalls).toBe(0);
      const aotRes = (mod.validateStringifyWithCodec as Run)(input);
      expect(encodeCalls).toBe(0);
      expect(refRes.ok).toBe(false);
      expect(aotRes).toEqual(refRes);
    }
  } finally {
    await cleanup();
  }
});

test("xor cold failure replay breaks early after the second match in both Ref and AOT", async () => {
  let thirdBranchRuns = 0;
  const ThreeWay = s.xor([
    s.int({ min: 0 }),
    s.number({ max: 10 }),
    s.number().refine((n) => {
      thirdBranchRuns++;
      return n > -100;
    }, "third"),
  ]);

  const { mod, cleanup } = await compileAndLoadAot({ ThreeWay });
  try {
    for (const run of [
      ThreeWay.decode,
      mod.decodeThreeWay as Run,
      ThreeWay.encode,
      mod.encodeThreeWay as Run,
      ThreeWay.validateStringify,
      mod.validateStringifyThreeWay as Run,
    ]) {
      thirdBranchRuns = 0;
      const res = run(5);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues).toEqual([
          {
            path: [],
            code: "invalid_union",
            message: "Input matched multiple xor branches (expected exactly 1)",
          },
        ]);
      }
      expect(thirdBranchRuns).toBe(0);
    }
  } finally {
    await cleanup();
  }
});

test("parameter usage scanning ignores string literals and property names while preserving real refs", async () => {
  const LitV = s.literal("v");
  const litCode = emitSchemaModule(LitV, { name: "LitV", tsTypes: true }).code;
  expect(litCode).toContain("function _LitV_str_root(_v: unknown): string");

  const ParamNames = s.object({
    v: s.string({ message: "v path issues" }),
    path: s.int(),
    issues: s.boolean(),
  });
  const DiscLayouts = s.union([
    s.object({ kind: s.literal('a"b'), note: s.string().optional() }).passthrough(),
    s.object({ opt: s.int().optional(), kind: s.literal(7), ok: s.boolean() }),
    s.object({ kind: s.literal(true), tag: s.asciiId(), opt: s.string().optional() }),
  ]);

  const { mod, cleanup } = await compileAndLoadAot({ LitV, ParamNames, DiscLayouts });
  try {
    expect((mod.stringifyLitV as (v: unknown) => string)("v")).toBe('"v"');
    const bad = { v: 1, path: "x", issues: "y" };
    expect((mod.decodeParamNames as Run)(bad)).toEqual(ParamNames.decode(bad));
    expect((mod.validateStringifyParamNames as Run)(bad)).toEqual(
      ParamNames.validateStringify(bad),
    );
    for (const sample of [
      { kind: 'a"b', extra: 1 },
      { kind: 7, ok: false },
      { opt: 2, kind: 7, ok: true },
      { kind: true, tag: "ok_1", opt: "hi" },
    ]) {
      expect((mod.stringifyDiscLayouts as (v: unknown) => string)(sample)).toBe(
        DiscLayouts.stringify(sample as never),
      );
      expect((mod.validateStringifyDiscLayouts as Run)(sample)).toEqual(
        DiscLayouts.validateStringify(sample),
      );
    }
  } finally {
    await cleanup();
  }
});

test("conditional schemas whose condition diverges between decode and is keep Ref === AOT parity on encode and cold diagnostics", async () => {
  const CondBounds = s.when(
    s.object({ a: s.int().optional() }, { extraKeys: "strip", minProps: 1 }),
    {
      then: s.object({ a: s.int().optional(), b: s.string() }),
      else: s.object({ c: s.int() }),
    },
  );
  const CondUnique = s.when(s.array(s.object({ a: s.int() }), { unique: true }), {
    then: s.array(s.object({ a: s.int(), b: s.int() })),
    else: s.never(),
  });
  const NestedBounds = s.object({ w: CondBounds, d: s.codec.intString() });
  const NestedUnique = s.object({ w: CondUnique, d: s.codec.intString() });

  const { mod, cleanup } = await compileAndLoadAot({
    CondBounds,
    CondUnique,
    NestedBounds,
    NestedUnique,
  });
  try {
    const boundsInputs: unknown[] = [{ b: "hello" }, { b: 123 }, { c: 1 }, { a: 1, b: "ok" }];
    for (const input of boundsInputs) {
      expect((mod.isCondBounds as (v: unknown) => boolean)(input)).toBe(CondBounds.is(input));
      expect((mod.decodeCondBounds as Run)(input)).toEqual(CondBounds.decode(input));
      expect((mod.encodeCondBounds as Run)(input)).toEqual(CondBounds.encode(input as never));
      expect((mod.validateStringifyCondBounds as Run)(input)).toEqual(
        CondBounds.validateStringify(input),
      );
    }
    expect(CondBounds.decode({ b: "hello" }).ok).toBe(false);
    expect(CondBounds.encode({ b: "hello" })).toEqual({
      ok: true,
      value: { b: "hello" },
    });
    expect((mod.encodeCondBounds as Run)({ b: "hello" })).toEqual({
      ok: true,
      value: { b: "hello" },
    });

    const uniqueInputs: unknown[] = [
      [
        { a: 1, b: 1 },
        { a: 1, b: 2 },
      ],
      [
        { a: 1, b: "bad" },
        { a: 1, b: 2 },
      ],
      [
        { a: 1, b: 1 },
        { a: 1, b: 1 },
      ],
    ];
    for (const input of uniqueInputs) {
      expect((mod.isCondUnique as (v: unknown) => boolean)(input)).toBe(CondUnique.is(input));
      expect((mod.decodeCondUnique as Run)(input)).toEqual(CondUnique.decode(input));
      expect((mod.encodeCondUnique as Run)(input)).toEqual(CondUnique.encode(input as never));
      expect((mod.validateStringifyCondUnique as Run)(input)).toEqual(
        CondUnique.validateStringify(input),
      );
    }
    const uniquePair = [
      { a: 1, b: 1 },
      { a: 1, b: 2 },
    ];
    expect(CondUnique.decode(uniquePair).ok).toBe(false);
    expect((mod.encodeCondUnique as Run)(uniquePair)).toEqual({ ok: true, value: uniquePair });

    const nestedBoundsInputs: unknown[] = [
      { w: { b: "hello" }, d: 42 },
      { w: { b: "hello" }, d: "bad" },
      { w: { b: 123 }, d: 42 },
      { w: { b: 123 }, d: "bad" },
      { w: { b: "hello" }, d: "42" },
    ];
    for (const input of nestedBoundsInputs) {
      expect((mod.isNestedBounds as (v: unknown) => boolean)(input)).toBe(NestedBounds.is(input));
      expect((mod.decodeNestedBounds as Run)(input)).toEqual(NestedBounds.decode(input));
      expect((mod.encodeNestedBounds as Run)(input)).toEqual(NestedBounds.encode(input as never));
      expect((mod.validateStringifyNestedBounds as Run)(input)).toEqual(
        NestedBounds.validateStringify(input),
      );
    }
    const encBadD = NestedBounds.encode({ w: { b: "hello" }, d: "bad" } as never);
    expect(encBadD.ok).toBe(false);
    if (!encBadD.ok) expect(encBadD.issues.map((i) => i.path)).toEqual([["d"]]);
    expect((mod.encodeNestedBounds as Run)({ w: { b: "hello" }, d: "bad" })).toEqual(encBadD);

    const nestedUniqueInputs: unknown[] = [
      { w: uniquePair, d: 42 },
      { w: uniquePair, d: "bad" },
      {
        w: [
          { a: 1, b: "x" },
          { a: 1, b: 2 },
        ],
        d: 42,
      },
    ];
    for (const input of nestedUniqueInputs) {
      expect((mod.isNestedUnique as (v: unknown) => boolean)(input)).toBe(NestedUnique.is(input));
      expect((mod.decodeNestedUnique as Run)(input)).toEqual(NestedUnique.decode(input));
      expect((mod.encodeNestedUnique as Run)(input)).toEqual(NestedUnique.encode(input as never));
      expect((mod.validateStringifyNestedUnique as Run)(input)).toEqual(
        NestedUnique.validateStringify(input),
      );
    }
  } finally {
    await cleanup();
  }
});

test("unions mixing s.never() with discriminated object branches match Ref diagnostics in AOT", async () => {
  const A = s.object({ kind: s.literal("a"), x: s.int() });
  const B = s.object({ kind: s.literal("b"), y: s.string() });
  const DiscWithNever = s.union([A, B, s.never()]);
  const NeverFirst = s.union([s.never(), A, B]);
  const PureDisc = s.union([A, B]);

  const { mod, cleanup } = await compileAndLoadAot({ DiscWithNever, NeverFirst, PureDisc });
  try {
    const inputs: unknown[] = [
      { kind: "a", x: 1 },
      { kind: "b", y: "hi" },
      { kind: "c", x: 1 },
      { kind: "a", x: "bad" },
      {},
      { x: 1 },
      42,
      null,
    ];
    for (const [name, schema] of [
      ["DiscWithNever", DiscWithNever],
      ["NeverFirst", NeverFirst],
      ["PureDisc", PureDisc],
    ] as const) {
      for (const input of inputs) {
        expect((mod[`is${name}`] as (v: unknown) => boolean)(input)).toBe(schema.is(input));
        expect((mod[`decode${name}`] as Run)(input)).toEqual(schema.decode(input));
        expect((mod[`encode${name}`] as Run)(input)).toEqual(schema.encode(input as never));
        expect((mod[`validateStringify${name}`] as Run)(input)).toEqual(
          schema.validateStringify(input),
        );
      }
    }
    const mixedBad = DiscWithNever.decode({ kind: "c", x: 1 });
    expect(mixedBad.ok).toBe(false);
    if (!mixedBad.ok) expect(mixedBad.issues[0]?.code).toBe("invalid_literal");
    const pureBad = PureDisc.decode({ kind: "c", x: 1 });
    expect(pureBad.ok).toBe(false);
    if (!pureBad.ok) expect(pureBad.issues[0]?.code).toBe("invalid_enum");
  } finally {
    await cleanup();
  }
});

test("non-encodable schemas do not emit unshared coldEnc helpers for domain cold checks", async () => {
  const NonEnc = s.object({ name: s.string().trim(), id: s.codec.intString() });
  const code = emitSchemaModule(NonEnc, { name: "NonEnc", tsTypes: true }).code;
  expect(code).not.toContain("coldEnc");

  const { mod, cleanup } = await compileAndLoadAot({ NonEnc });
  try {
    for (const input of [
      { name: "ok", id: 7 },
      { name: "ok", id: "bad" },
      { name: 123, id: 7 },
      { name: 123, id: "bad" },
    ]) {
      expect((mod.validateStringifyNonEnc as Run)(input)).toEqual(NonEnc.validateStringify(input));
    }
  } finally {
    await cleanup();
  }
});
