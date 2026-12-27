import { test, expect } from "bun:test";
import { s, formatIssues, type Result, type AnySchema } from "../../src/index.ts";
import { compileAndLoadAot } from "./property-support.ts";
import { refEncode } from "../../src/ref/index.ts";
import * as jsc from "../../bench/workloads.gen.ts";
import * as v8 from "../../bench/workloads.v8.gen.ts";
import {
  CleanOrderArraySchema,
  Union20Schema,
  CheckoutSchema,
  PageSchema,
} from "../../bench/workloads.schema.ts";
import {
  nestedPool,
  checkoutPool,
  rejectedCheckout,
  eventPool,
  pagePool,
  pageDomain,
} from "../../bench/workloads.data.ts";

test("events select one tag for validation, decoding, encoding and checked JSON on both targets", () => {
  for (const engine of [jsc, v8]) {
    for (const event of eventPool) {
      const parsed = { kind: event.kind, seq: event.seq, payload: event.payload };
      expect<Result<unknown>>(engine.decodeUnion20(event)).toEqual({ ok: true, value: parsed });
      expect<Result<unknown>>(Union20Schema.decode(event)).toEqual({ ok: true, value: parsed });
      for (const bad of [
        {},
        null,
        { ...event, kind: "unknown" },
        { ...event, kind: 0 },
        { ...event, payload: 7 },
        { ...event, seq: 0.3 },
        Object.create(event) as unknown,
      ]) {
        const ref = Union20Schema.decode(bad);
        expect(ref.ok).toBe(false);
        expect(Union20Schema.is(bad)).toBe(false);
        expect(engine.isUnion20(bad)).toBe(false);
        for (const actual of [
          engine.decodeUnion20(bad),
          refEncode(Union20Schema, bad as never),
          engine.encodeUnion20(bad as never),
          Union20Schema.validateStringify(bad),
          engine.validateStringifyUnion20(bad),
        ])
          expect(actual).toEqual(ref);
      }
    }
  }
});

test("actual checkout and query samples match their business projections on both engines", () => {
  for (const engine of [jsc, v8]) {
    for (const [i, input] of checkoutPool.entries()) {
      const good = { ok: true, value: nestedPool[i]! } as const;
      expect(CheckoutSchema.decode(input)).toEqual(good);
      expect(engine.decodeCheckout(input)).toEqual(good);
      const bad = CheckoutSchema.decode(rejectedCheckout[i]);
      expect(bad).toMatchObject({
        ok: false,
        issues: [{ path: ["items", 9, "qty"], code: "too_small" }],
      });
      expect(engine.decodeCheckout(rejectedCheckout[i])).toEqual(bad);
      const page = pageDomain[i]!;
      for (const decode of [PageSchema.decode, engine.decodePage])
        expect(decode(pagePool[i])).toEqual({ ok: true, value: page });
      for (const encode of [PageSchema.encode, engine.encodePage])
        expect(encode(page)).toEqual({
          ok: true,
          value: { page: String(page.page), limit: String(page.limit) },
        });
    }
  }
});

type Run = (x: unknown) => Result<unknown>;
async function generated(schema: AnySchema, check: (x: unknown) => void, inputs: unknown[]) {
  const { mod, cleanup } = await compileAndLoadAot({ Event: schema });
  try {
    for (const input of inputs)
      for (const method of ["decode", "encode", "validateStringify"]) {
        check((mod[method + "Event"] as Run)(input));
      }
  } finally {
    await cleanup();
  }
}

test("declared discriminator takes precedence when another field also partitions the branches", async () => {
  for (const key of ["kind", "__proto__", "k.x"]) {
    const Event = s.discriminatedUnion(key, [
      s.object({ code: s.literal(1), [key]: s.literal("placed") }),
      s.object({ code: s.literal(2), [key]: s.literal("refund") }),
    ]);
    const inputs = [1, 2, 0].map((code) => ({ code, [key]: "no-such-event" }));
    const expected = {
      ok: false,
      issues: [{ path: [key], code: "invalid_enum", expected: "placed | refund" }],
    };
    for (const x of inputs) expect(Event.decode(x)).toMatchObject(expected);
    await generated(Event, (r) => expect(r).toMatchObject(expected), inputs);
  }
});

test("ambiguous tag assignments are rejected when defining an explicit discriminator", () => {
  for (const tag of ["a", "constructor", "0", "", "二"]) {
    const A = s.object({ kind: s.enum([tag, "another"]), n: s.int() });
    const B = s.object({ kind: s.literal(tag), n: s.string() });
    expect(() => s.discriminatedUnion("kind", [A, B])).toThrow(/kind/);
    expect(s.union([A, B]).decode({ kind: tag, n: "a" }).ok).toBe(true);
  }
});

test("optimizing equal event bodies preserves the tag position for each branch", async () => {
  const Event = s.union([
    s.object({ kind: s.literal("a"), id: s.int(), qty: s.int() }),
    s.object({ id: s.int(), kind: s.literal("b"), qty: s.int() }),
    s.object({ id: s.int(), qty: s.int(), kind: s.literal("c") }),
  ]);
  const { mod, cleanup } = await compileAndLoadAot({ Event });
  try {
    for (const id of [1, 5, 23])
      for (const input of [
        { kind: "a", id, qty: 2 },
        { id, kind: "b", qty: 2 },
        { id, qty: 2, kind: "c" },
      ]) {
        for (const method of ["decode", "encode", "validateStringify"] as const) {
          const actual = (mod[method + "Event"] as Run)(input);
          const expected = Event[method](input as never);
          expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        }
      }
  } finally {
    await cleanup();
  }
});

test("an outer union preserves nested event diagnostics", async () => {
  const child = s.union([
    s.object({ kind: s.literal("a"), n: s.int() }),
    s.object({ kind: s.literal("b"), n: s.string() }),
  ]);
  const Event = s.union([child, s.object({ kind: s.literal("c"), v: s.int() })]);
  const { mod, cleanup } = await compileAndLoadAot({ Event });
  try {
    for (const kind of ["a", "b", "c", "x", null]) {
      const x = { kind };
      expect((mod.decodeEvent as Run)(x)).toEqual(Event.decode(x));
    }
  } finally {
    await cleanup();
  }
});

test("a custom field message covers both malformed wire input and decoded bounds", async () => {
  const message = "请检查订单参数";
  const Order = s.object({
    amount: s.codec.intString({ min: 1, message }),
    tax: s.codec.numberString({ min: 0, message }),
    date: s.codec.isoDate({ message }),
    page: s.coerce.int({ min: 1, message }),
    limit: s.coerce.number({ min: 1, message }),
  });
  const good = { amount: "100", tax: "2", date: "2026-01-01", page: "1", limit: "2" };
  const { mod, cleanup } = await compileAndLoadAot({ Order });
  try {
    for (const [field, bad] of Object.entries({
      amount: ["hello", "0", null],
      tax: ["-", "-1", true],
      date: ["not-a-date", "2025-02-29", 2],
      page: ["no", "0", false],
      limit: ["", "-1", []],
    })) {
      for (const value of bad) {
        const input = { ...good, [field]: value };
        const r = Order.decode(input);
        expect(r.ok).toBe(false);
        expect((mod.decodeOrder as Run)(input)).toEqual(r);
        if (!r.ok)
          for (const locale of ["en", "zh-CN"] as const)
            expect(formatIssues(r.issues, locale)).toEqual([field + " " + message]);
      }
    }
  } finally {
    await cleanup();
  }
});

test("a guard requires own checkout fields even when inherited values have valid types", () => {
  const input = nestedPool[0]!;
  for (const engine of [jsc, v8]) {
    for (const key of ["sku", "qty", "price", "discount"] as const) {
      for (const index of [0, 4, 9]) {
        const item = input.items[index]!;
        const inherited = Object.assign(Object.create({ [key]: item[key] }) as object, item);
        Reflect.deleteProperty(inherited, key);
        const request = { ...input, items: input.items.with(index, inherited) };
        expect(engine.isNestedPayload(request)).toBeFalse();
        expect(engine.decodeCheckout(request)).toEqual(CheckoutSchema.decode(request));
        expect(engine.decodeCheckout(request)).toMatchObject({
          ok: false,
          issues: [{ code: "missing_key", path: ["items", index, key] }],
        });
        Object.defineProperty(inherited, key, { value: item[key], enumerable: true });
        expect(engine.isNestedPayload(request)).toBeTrue();
      }
    }
  }
});

test("benchmark preflight checks every adapter on the full sample pool on each runtime", () => {
  for (const engine of ["node", "bun"]) {
    const result = Bun.spawnSync([engine, "bench/compiled-bench.ts"], {
      env: { ...process.env, BENCH_VERIFY: "1" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
}, 15000);

test("flat arrays serialize only schema fields in order without consulting input toJSON", () => {
  for (const size of [0, 1, 2, 16, 1000]) {
    const rows = Array.from({ length: size }, (_, i) => ({
      trace: "private",
      amount: i === 0 ? -0 : i,
      active: i % 2 === 0,
      createdAt: "2026-12-26T06:00:00.000Z",
      id: "ord-" + i,
      status: "paid" as const,
      toJSON: () => "not an order",
    }));
    const expected = JSON.stringify(
      rows.map(({ id, status, amount, active, createdAt }) => ({
        id,
        status,
        amount,
        active,
        createdAt,
      })),
    );
    for (const stringify of [
      CleanOrderArraySchema.stringify,
      jsc.stringifyCleanOrderArray,
      v8.stringifyCleanOrderArray,
    ]) {
      expect(stringify(rows)).toBe(expected);
    }
  }
});
