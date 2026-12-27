import { expect, test } from "bun:test";
import { diffSchemas } from "../../src/audit/index.ts";
import { s, type AnySchema } from "../../src/index.ts";
import { refDecode } from "../../src/ref/index.ts";

function preserved(before: AnySchema, after: AnySchema, ...inputs: unknown[]) {
  for (const x of inputs) {
    const old = refDecode(before, x);
    expect(old.ok).toBe(true);
    expect(refDecode(after, x)).toEqual(old);
  }
  const diff = diffSchemas(before, after);
  expect(diff.breaking, diff.summary).toEqual([]);
  expect(diff.compatible).toBe(true);
  return diff;
}

function lost(before: AnySchema, after: AnySchema, input: unknown) {
  expect(refDecode(before, input).ok).toBe(true);
  expect(refDecode(after, input).ok).toBe(false);
  const diff = diffSchemas(before, after);
  expect(diff.compatible, diff.summary).toBe(false);
  return diff;
}

const trim = (min: number) => s.string({ min }).trim();

test("I42: wider checks preserve old outputs through transforms, codecs and containers", () => {
  for (const n of [1, 2, 4]) {
    const a = trim(n),
      b = trim(n - 1);
    const text = " ".repeat(n) + "x",
      other = "y".repeat(n);
    const keys = [text, other];
    const rows = new Map(keys.map((k) => [k, 1]));
    const conversions = [
      [a.array({ unique: true }), b.array({ unique: true }), keys],
      [s.record(a, s.int()), s.record(b, s.int()), Object.fromEntries(rows)],
      [s.map(a, s.int(), { min: 2 }), s.map(b, s.int(), { min: 2 }), rows],
      [s.set(a, { min: 2 }), s.set(b, { min: 2 }), new Set(keys)],
      [a.and(s.string()), b.and(s.string()), other],
      [
        a.default("d").array({ unique: true }),
        b.default("d").array({ unique: true }),
        [undefined, text],
      ],
      [
        s.codec.intString({ min: n }).array({ unique: true }),
        s.codec.intString({ min: n - 1 }).array({ unique: true }),
        [String(n)],
      ],
    ] as const;
    for (const [prev, next, input] of conversions) {
      const diff = preserved(prev, next, input);
      expect(diff.safe.map((c) => c.code)).toEqual(["relaxed_min"]);
    }
  }
});

test("I42: a shared callback receives identical old values after a field check widens", () => {
  const seen = { calls: 0 };
  type Row = { x: number; label: string };
  const valid = ({ x }: Row) => {
    seen.calls++;
    return x > 0;
  };
  const display = ({ x, label }: Row) => {
    seen.calls++;
    return label + x;
  };
  const encode = (value: string) => ({ label: value, x: 1 });
  for (const min of [1, 2, 10]) {
    const row = (n: number) =>
      s.object({ x: s.int({ min: n }), label: s.string().trim() }).strict();
    const a = row(min),
      b = row(min - 1);
    const wrap = (wire: typeof a) =>
      s.codec({ name: "display", wire, domain: s.string(), decode: display, encode });
    const input = { label: " a ", x: min };
    for (const [left, right] of [
      [a.refine(valid), b.refine(valid)],
      [a.transform(s.string(), display), b.transform(s.string(), display)],
      [wrap(a), wrap(b)],
    ] as const) {
      const count = seen.calls;
      expect(diffSchemas(left, right).safe.map((c) => [c.path, c.code])).toEqual([
        ["x", "relaxed_min"],
      ]);
      expect(seen.calls).toBe(count);
      preserved(left, right, input);
    }
    preserved(
      a.refine(valid),
      a.strip().extend({ note: s.string().optional() }).refine(valid),
      input,
    );
    preserved(a.array({ unique: true }), a.partial().array({ unique: true }), [input]);
  }
});

test("I42: property order matters to callbacks, while deep uniqueness ignores it", () => {
  const first = (x: object) => Object.keys(x)[0] === "a";
  const a = s.object({ a: s.int({ min: 1 }), b: s.int() }).strict();
  const b = s.object({ b: s.int(), a: s.int({ min: 0 }) }).strict();
  const value = { a: 1, b: 2 };
  for (const next of [b, b.extend({ c: s.int().optional() })]) {
    preserved(a.array({ unique: true }), next.array({ unique: true }), [value, { a: 2, b: 1 }]);
    preserved(a.and(s.object({})), next.and(s.object({})), value);
    const diff = lost(a.refine(first), next.refine(first), value);
    expect(diff.breaking.map((c) => c.code)).toEqual(["projection_changed"]);
    expect(diff.safe.some((c) => c.code === "relaxed_min" && c.path === "a")).toBe(true);
  }
});

test("I42: only a changed winner can alter old union conversions", () => {
  const unique = { unique: true };
  const a = trim(2),
    b = trim(1);
  const num = s.int();
  const input = [" x", 1];
  preserved(a.or(num).array(unique), a.or(num).or(s.boolean()).array(unique), input);
  const nested = preserved(
    a.or(num).or(s.boolean()).array(unique),
    b.or(num).or(s.boolean()).array(unique),
    input,
  );
  expect(nested.safe.map((c) => c.path)).toEqual(["<root>[]|0|0"]);
  preserved(a.or(num).array(unique), num.or(a).array(unique), input);
  preserved(num.or(a).array(unique), num.or(b).array(unique), input);
  preserved(a.or(num).array(unique), b.or(num).array(unique), input);
  preserved(s.union([a, num]).array(unique), s.union([a, num, s.string()]).array(unique), input);
  lost(s.union([s.string(), num]).array(unique), s.union([a, s.string(), num]).array(unique), [
    "x",
    " x",
  ]);
  lost(a.or(s.string()).array(unique), b.or(s.string()).array(unique), [" ", "  "]);
});

test("I42: an earlier conversion may replace a fallback and collapse distinct keys", () => {
  for (const fallback of ["catch", "union"]) {
    const key = (n: number) =>
      fallback === "catch" ? trim(n).catch("fallback") : trim(n).or(s.string());
    const a = key(3),
      b = key(2);
    const keys = ["x", " x"];
    if (fallback === "catch") keys[0] = "  x";
    const map = new Map(keys.map((k) => [k, 1]));
    const set = new Set(keys);
    lost(a.array({ unique: true }), b.array({ unique: true }), keys);
    if (fallback === "union") {
      const keyUnion = (min: number) => trim(min).or(s.string());
      lost(s.record(keyUnion(3), s.int()), s.record(keyUnion(2), s.int()), Object.fromEntries(map));
    }
    const two = (v: { size: number }) => v.size === 2;
    for (const min of [0, 1, 2]) {
      const maps = [s.map(a, s.int(), { min }), s.map(b, s.int(), { min })] as const;
      const sets = [s.set(a, { min }), s.set(b, { min })] as const;
      for (const [old, next, x] of [
        [...maps, map],
        [...sets, set],
      ] as const) {
        expect(refDecode(old, x).ok).toBe(true);
        expect(refDecode(next, x).ok).toBe(min < 2);
        expect(diffSchemas(old, next).compatible).toBe(min < 2);
        lost(old.refine(two), next.refine(two), x);
      }
    }
  }
});

test("I42: defaults and nullable wrappers distinguish new inputs from changed old values", () => {
  const opts = { unique: true };
  for (const n of [0, 1, 2]) {
    preserved(s.int().array(opts), s.int().default(n).array(opts), [n, n + 1]);
    preserved(trim(n).array(opts), trim(n).nullable().array(opts), [" x "]);
    lost(s.unknown().array(opts), s.unknown().default(n).array(opts), [undefined, n]);
    const field = s.unknown().transform(s.unknown(), (x) => (x === null ? n : null));
    lost(field.array(opts), field.nullable().array(opts), [null, n]);
    const hasNone = (x: object) => !Object.hasOwn(x, "x");
    const a = s.object({ x: s.int().optional() });
    const b = s.object({ x: s.int().default(n) });
    lost(a.refine(hasNone), b.refine(hasNone), {});
    lost(a.array(opts), b.array(opts), [{}, { x: n }]);
    const check = (x: number) => x !== n;
    lost(
      s.object({ x: s.int().optional().refine(check) }),
      s.object({ x: s.int().default(n).refine(check) }),
      {},
    );
  }
});

test("I42: lazy edges retain the conversion context of the enclosing observer", () => {
  type Tree = { x: number; next?: Tree };
  const ok = (v: Tree) => v.next?.x !== 1;
  const fallback = { x: 2 };
  const tree = (min: number, useCatch: boolean) =>
    s
      .recursive<Tree, unknown>((self) =>
        s.object({ x: s.int({ min }), next: (useCatch ? self.catch(fallback) : self).optional() }),
      )
      .refine(ok);
  for (const x of [2, 3]) {
    preserved(tree(2, false), tree(1, false), { x, next: { x: 2 } });
    lost(tree(2, true), tree(1, true), { x, next: { x: 1 } });
  }
});

test("I42: retaining more fields cannot merge distinct rows when the old keys can be recovered", () => {
  const a = s.object({ x: s.int() });
  const more = a.extend({ extra: s.unknown().optional() });
  const closed = a.strict();
  const withLabel = closed.extend({ label: s.string().default("new") });
  for (const [before, after] of [
    [a, a.passthrough()],
    [a, more],
    [closed, withLabel],
  ] as const) {
    const rows = [{ x: 1 }, { x: 2 }];
    const prev = before.array({ unique: true }),
      next = after.array({ unique: true });
    expect(prev.decode(rows).ok).toBe(true);
    expect(next.decode(rows).ok).toBe(true);
    expect(diffSchemas(prev, next).breaking).toEqual([]);
  }
  const onlyX = (row: object) => Object.keys(row).length === 1;
  lost(a.refine(onlyX), more.refine(onlyX), { x: 1, extra: true });
  lost(closed.refine(onlyX), withLabel.refine(onlyX), { x: 2 });
  const same = s.object({ x: s.int(), extra: s.int() });
  const tag = s
    .object({ x: s.int(), other: s.int() })
    .transform(same, ({ x, other }) => ({ x, extra: other }));
  lost(tag.or(a).array({ unique: true }), tag.or(more).array({ unique: true }), [
    { x: 1, other: 2 },
    { x: 1, extra: 2 },
  ]);
});

test("I42: a tag still identifies each branch when both branches widen and reorder", () => {
  const tag = (k: string, min: number) => s.object({ k: s.literal(k), n: s.int({ min }) });
  for (const min of [1, 2, 3]) {
    const prev = tag("a", min).or(tag("b", min));
    const next = tag("b", min - 1).or(tag("a", min - 1));
    const diff = preserved(prev.array({ unique: true }), next.array({ unique: true }), [
      { k: "a", n: min },
      { k: "b", n: min },
    ]);
    expect(diff.safe.map((c) => c.code)).toEqual(["relaxed_min", "relaxed_min"]);
  }
});

test("I42: exclusive alternatives and predicates observe acceptance independently of key order", () => {
  const a = s.object({ a: s.int(), b: s.int() });
  const b = s.object({ b: s.int(), a: s.int() });
  const x = { a: 1, b: 2 };
  preserved(s.xor([a, s.object({ c: s.int() })]), s.xor([b, s.object({ c: s.int() })]), x);
  preserved(s.when(a, { then: s.unknown() }), s.when(b, { then: s.unknown() }), x);
  preserved(s.xor([trim(2), s.int()]), s.xor([trim(1), s.int()]), " a", 1);
  lost(s.xor([trim(2), s.literal("a")]), s.xor([trim(1), s.literal("a")]), "a");
});

test("I42: compatible changes preserve accepted two-element arrays across conversion families", () => {
  const inputs = [
    undefined,
    null,
    -1,
    0,
    1,
    2,
    "0",
    "-0",
    "",
    " ",
    "  ",
    "x",
    " x",
    "x ",
    "xx",
    " y",
    "abc",
    "a",
    "d",
    "z",
    "D",
    "x\t",
    "\t",
    {},
    { a: 1 },
    { a: 0, b: 2 },
    { a: 1, b: 2 },
    { a: 2, b: 1 },
    { b: 1, a: 2 },
    { a: 1, c: 2 },
  ];
  const pairs = inputs.flatMap((x, i) => inputs.slice(i + 1).map((y) => [x, y]));
  const text = [s.string(), s.string().trim(), s.string().toUpperCase(), trim(1), trim(2), trim(3)];
  const base = [
    ...text,
    s.int(),
    s.unknown(),
    s.literal("y"),
    s.codec.intString(),
    s.int({ min: 1 }),
    s.object({ a: s.int() }),
    s.object({ a: s.int(), b: s.int() }).strict(),
    s.object({ b: s.int(), a: s.int() }),
    s.object({ a: s.int() }).passthrough(),
    s.unknown().default(0),
  ];
  const fields = [
    ...base,
    ...base.map((f) => f.nullable()),
    ...text.flatMap((f) => [f.default("x"), f.catch("x")]),
    ...base.flatMap((f) => base.map((g) => f.or(g))),
  ];
  // Compute acceptance once per schema. A set bit in A & ~B is a
  // concrete old input that B lost, regardless of the IR diff.
  const cases = fields.map((field, index) => {
    const schema = field.array({ unique: true });
    let accepted = 0n;
    for (const [i, input] of pairs.entries())
      if (schema.decode(input).ok) accepted |= 1n << BigInt(i);
    return { schema, index, accepted };
  });
  let losses = 0;
  for (const a of cases)
    for (const b of cases) {
      const missing = a.accepted & ~b.accepted;
      if (!missing) continue;
      losses++;
      const diff = diffSchemas(a.schema, b.schema);
      if (diff.compatible) {
        const witness = pairs[missing.toString(2).length - 1];
        throw Error(
          `Schema ${a.index} -> ${b.index} lost ${JSON.stringify(witness)}. ${diff.summary}`,
        );
      }
    }
  expect(losses).toBeGreaterThan(0);
});
