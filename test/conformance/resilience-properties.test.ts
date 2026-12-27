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
import { mergeIntersect } from "../../src/ref/helpers.ts";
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
      expect(formatIssues(r.issues, "zh-CN")).toEqual([
        "email 请输入有效的邮箱地址",
        "name 至少需要 3 个字符",
        "count 请输入整数",
        "age 请输入整数",
        "sku 格式不正确",
        "qty 不能小于 2",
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
      expect(formatIssues(r.issues, "zh-CN")).toEqual([
        "boolean 请输入布尔值",
        "date 请输入日期",
        "text 请输入文本",
        "flag 请输入布尔值",
        "int 请输入整数",
        "big 请输入整数",
        "number 请输入数字",
        "json 请输入有效的 JSON",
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
