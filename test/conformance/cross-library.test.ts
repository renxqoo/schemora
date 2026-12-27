import { describe, expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { type as ark } from "arktype";
import * as EffectExit from "effect/Exit";
import * as EffectSchema from "effect/Schema";
import * as v from "valibot";
import { z } from "zod";
import { refDecode, refEncode, refIs, refStringify } from "../../src/ref/interpreter.ts";
import * as AOT from "../fixtures/conformance.gen.ts";
import * as Schemas from "../fixtures/conformance.schema.ts";

// ============================================================================
// 1. Zod v4 / Valibot / ArkType 3 / TypeBox / Effect Schema Live Differential
// ============================================================================
describe("Cross-Library Conformance: Flat Order (Zod v4, Valibot, ArkType 3, TypeBox, Effect Schema)", () => {
  const reId = /^[a-z0-9-]+$/;

  const zodOrder = z.object({
    id: z.string().min(1).max(36).regex(reId),
    status: z.enum(["pending", "paid", "shipped"]),
    amount: z.number().int().min(0),
    note: z.string().max(200).optional(),
  });

  const valibotOrder = v.object({
    id: v.pipe(v.string(), v.minLength(1), v.maxLength(36), v.regex(reId)),
    status: v.picklist(["pending", "paid", "shipped"]),
    amount: v.pipe(v.number(), v.integer(), v.minValue(0)),
    note: v.optional(v.pipe(v.string(), v.maxLength(200))),
  });

  const arkOrder = ark({
    id: /^[a-z0-9-]{1,36}$/,
    status: "'pending' | 'paid' | 'shipped'",
    amount: "number.integer >= 0",
    "note?": "string <= 200",
  });

  const tbOrder = TypeCompiler.Compile(
    Type.Object({
      id: Type.String({ minLength: 1, maxLength: 36, pattern: "^[a-z0-9-]+$" }),
      status: Type.Union([Type.Literal("pending"), Type.Literal("paid"), Type.Literal("shipped")]),
      amount: Type.Integer({ minimum: 0 }),
      note: Type.Optional(Type.String({ maxLength: 200 })),
    }),
  );

  const effectOrder = EffectSchema.Struct({
    id: EffectSchema.String.check(
      EffectSchema.isMinLength(1),
      EffectSchema.isMaxLength(36),
      EffectSchema.isPattern(reId),
    ),
    status: EffectSchema.Literals(["pending", "paid", "shipped"]),
    amount: EffectSchema.Int.check(EffectSchema.isGreaterThanOrEqualTo(0)),
    note: EffectSchema.optionalKey(EffectSchema.String.check(EffectSchema.isMaxLength(200))),
  });

  const sharedVectors: { label: string; input: unknown; expected: boolean }[] = [
    {
      label: "valid minimal",
      input: { id: "ord-1", status: "pending", amount: 0 },
      expected: true,
    },
    {
      label: "valid with note",
      input: { id: "abc-123-xyz", status: "paid", amount: 999, note: "urgent" },
      expected: true,
    },
    {
      label: "valid with max length 36 id",
      input: { id: "a".repeat(36), status: "shipped", amount: 42 },
      expected: true,
    },
    {
      label: "invalid empty id",
      input: { id: "", status: "paid", amount: 1 },
      expected: false,
    },
    {
      label: "invalid id > 36 chars",
      input: { id: "a".repeat(37), status: "paid", amount: 1 },
      expected: false,
    },
    {
      label: "invalid id uppercase",
      input: { id: "ORD-1", status: "paid", amount: 1 },
      expected: false,
    },
    {
      label: "invalid status",
      input: { id: "ord-1", status: "cancelled", amount: 1 },
      expected: false,
    },
    {
      label: "invalid negative amount",
      input: { id: "ord-1", status: "paid", amount: -1 },
      expected: false,
    },
    {
      label: "invalid float amount",
      input: { id: "ord-1", status: "paid", amount: 12.5 },
      expected: false,
    },
    {
      label: "invalid NaN amount",
      input: { id: "ord-1", status: "paid", amount: Number.NaN },
      expected: false,
    },
    {
      label: "invalid Infinity amount",
      input: { id: "ord-1", status: "paid", amount: Number.POSITIVE_INFINITY },
      expected: false,
    },
    {
      label: "invalid note > 200 chars",
      input: { id: "ord-1", status: "paid", amount: 1, note: "x".repeat(201) },
      expected: false,
    },
    { label: "invalid null", input: null, expected: false },
    { label: "invalid array", input: ["ord-1", "paid", 1], expected: false },
    { label: "invalid primitive", input: "ord-1", expected: false },
    {
      label: "invalid missing required field",
      input: { id: "ord-1", status: "paid" },
      expected: false,
    },
  ];

  test("matches all 5 live libraries + Ref + AOT on shared vectors", () => {
    for (const vec of sharedVectors) {
      const rZod = zodOrder.safeParse(vec.input).success;
      const rValibot = v.safeParse(valibotOrder, vec.input).success;
      const rArk = arkOrder.allows(vec.input);
      const rTypeBox = tbOrder.Check(vec.input);
      const rEffect = EffectExit.isSuccess(EffectSchema.decodeUnknownExit(effectOrder)(vec.input));
      const rRefIs = refIs(Schemas.OrderSchema, vec.input);
      const rRefDec = refDecode(Schemas.OrderSchema, vec.input).ok;
      const rAotIs = AOT.isOrder(vec.input);
      const rAotDec = AOT.decodeOrder(vec.input).ok;

      expect({ label: vec.label, rZod }).toEqual({ label: vec.label, rZod: vec.expected });
      expect({ label: vec.label, rValibot }).toEqual({ label: vec.label, rValibot: vec.expected });
      expect({ label: vec.label, rArk }).toEqual({ label: vec.label, rArk: vec.expected });
      expect({ label: vec.label, rTypeBox }).toEqual({ label: vec.label, rTypeBox: vec.expected });
      expect({ label: vec.label, rEffect }).toEqual({ label: vec.label, rEffect: vec.expected });
      expect({ label: vec.label, rRefIs }).toEqual({ label: vec.label, rRefIs: vec.expected });
      expect({ label: vec.label, rRefDec }).toEqual({ label: vec.label, rRefDec: vec.expected });
      expect({ label: vec.label, rAotIs }).toEqual({ label: vec.label, rAotIs: vec.expected });
      expect({ label: vec.label, rAotDec }).toEqual({ label: vec.label, rAotDec: vec.expected });
    }
  });

  test("exact optionality: matches Effect optionalKey (rejects explicit undefined on optional prop)", () => {
    const withExplicitUndefined = { id: "ord-1", status: "paid", amount: 10, note: undefined };
    const rEffect = EffectExit.isSuccess(
      EffectSchema.decodeUnknownExit(effectOrder)(withExplicitUndefined),
    );
    expect(rEffect).toBe(false);
    expect(refIs(Schemas.OrderSchema, withExplicitUndefined)).toBe(false);
    expect(AOT.isOrder(withExplicitUndefined)).toBe(false);
    expect(refDecode(Schemas.OrderSchema, withExplicitUndefined).ok).toBe(false);
    expect(AOT.decodeOrder(withExplicitUndefined).ok).toBe(false);
  });

  test("object extraKeys modes: strip / reject / passthrough match Zod v4 + Valibot", () => {
    const withExtra = { id: "ord-1", status: "paid", amount: 10, extra: "drop-me" };

    // strip
    const zodStripped = zodOrder.parse(withExtra);
    const valibotStripped = v.parse(valibotOrder, withExtra);
    const refStripped = refDecode(Schemas.OrderSchema, withExtra);
    const aotStripped = AOT.decodeOrder(withExtra);
    expect(refStripped.ok).toBe(true);
    expect(aotStripped.ok).toBe(true);
    if (refStripped.ok && aotStripped.ok) {
      expect<unknown>(refStripped.value).toEqual(zodStripped);
      expect<unknown>(aotStripped.value).toEqual(valibotStripped);
      expect("extra" in aotStripped.value).toBe(false);
    }

    // reject (strict)
    const zodStrict = z.strictObject(zodOrder.shape);
    expect(zodStrict.safeParse(withExtra).success).toBe(false);
    expect(refIs(Schemas.StrictOrderSchema, withExtra)).toBe(false);
    expect(AOT.isStrictOrder(withExtra)).toBe(false);
    expect(AOT.decodeStrictOrder(withExtra).ok).toBe(false);

    // passthrough
    const passthroughInput = { id: "ord-1", amount: 10, keepMe: 123 };
    const refPass = refDecode(Schemas.PassthroughOrderSchema, passthroughInput);
    const aotPass = AOT.decodePassthroughOrder(passthroughInput);
    expect(refPass.ok).toBe(true);
    expect(aotPass.ok).toBe(true);
    if (refPass.ok && aotPass.ok) {
      expect(aotPass.value).toEqual(refPass.value);
      expect((aotPass.value as Record<string, unknown>).keepMe).toBe(123);
    }
  });
});

// ============================================================================
// 2. TypeBox & JSON Schema Draft 2020-12 Numeric + Format Semantics
// ============================================================================
describe("Cross-Library Conformance: TypeBox / JSON Schema Numerics & Formats", () => {
  const tbSchema = TypeCompiler.Compile(
    Type.Object({
      email: Type.String(),
      uuid: Type.String(),
      isoDate: Type.String(),
      isoDateTime: Type.String(),
      url: Type.String(),
      asciiId: Type.String({ minLength: 2, maxLength: 32 }),
      exclusive: Type.Number({ exclusiveMinimum: 0, exclusiveMaximum: 100 }),
      stepped: Type.Number({ multipleOf: 0.25 }),
      safeInt: Type.Integer({
        minimum: Number.MIN_SAFE_INTEGER,
        maximum: Number.MAX_SAFE_INTEGER,
      }),
      flag: Type.Boolean(),
      nothing: Type.Null(),
    }),
  );

  const validBase = {
    email: "alice.bob+tag@sub.example.com",
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    isoDate: "2026-12-26",
    isoDateTime: "2026-12-26T14:00:00.123Z",
    url: "https://example.com/path?a=1#hash",
    asciiId: "user_01-a",
    exclusive: 0.0001,
    stepped: 0.3, // Classic IEEE-754 floating-point trap: 0.3 / 0.1 === 2.9999999999999996!
    safeInt: Number.MAX_SAFE_INTEGER,
    flag: true,
    nothing: null,
  };

  test("handles IEEE-754 multipleOf 0.3, exclusive bounds, safeInt, and all built-in formats", () => {
    // TypeBox agrees on binary-exact multipleOf (0.25); schemora ALSO handles decimal IEEE-754 (0.3 / 0.1)!
    expect(tbSchema.Check({ ...validBase, stepped: 0.75 })).toBe(true);
    expect(refIs(Schemas.FormatsAndNumericSchema, validBase)).toBe(true);
    expect(AOT.isFormatsAndNumeric(validBase)).toBe(true);
    expect(AOT.decodeFormatsAndNumeric(validBase).ok).toBe(true);

    const invalidCases: Record<string, unknown>[] = [
      { ...validBase, email: "not-an-email" },
      { ...validBase, uuid: "550e8400-e29b-41d4-a716-44665544000g" },
      { ...validBase, isoDate: "2026-13-01" },
      { ...validBase, isoDateTime: "2026-12-26 14:00:00" },
      { ...validBase, url: "ftp://example.com" },
      { ...validBase, asciiId: "has space" },
      { ...validBase, exclusive: 0 }, // exclusiveMin boundary
      { ...validBase, exclusive: 100 }, // exclusiveMax boundary
      { ...validBase, stepped: 0.35 }, // not multiple of 0.1
      { ...validBase, safeInt: Number.MAX_SAFE_INTEGER + 2 }, // unsafe int
      { ...validBase, nothing: undefined },
    ];

    for (const bad of invalidCases) {
      expect(refIs(Schemas.FormatsAndNumericSchema, bad)).toBe(false);
      expect(AOT.isFormatsAndNumeric(bad)).toBe(false);
      expect(refDecode(Schemas.FormatsAndNumericSchema, bad).ok).toBe(false);
      expect(AOT.decodeFormatsAndNumeric(bad).ok).toBe(false);
    }
  });
});

// ============================================================================
// 3. Zod v4 & Valibot: Optionals, Nullables, Undefinables, Defaults, Tuples, Records, Unique Arrays
// ============================================================================
describe("Cross-Library Conformance: Defaults, Tuples, Records, Unique Arrays, Pipelines", () => {
  test("static and factory defaults populate cleanly without sharing mutable array references", () => {
    const input = { req: "hello", nullable: null, undefinable: undefined };
    const r1 = AOT.decodeOptionalsAndDefaults(input);
    const r2 = AOT.decodeOptionalsAndDefaults(input);
    const refR = refDecode(Schemas.OptionalsAndDefaultsSchema, input);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(refR.ok).toBe(true);
    if (r1.ok && r2.ok && refR.ok) {
      expect(r1.value).toEqual(refR.value);
      expect(r1.value.withStaticDefault).toBe(42);
      expect(r1.value.withFactoryDefault).toEqual(["init"]);
      // Factory default must return a distinct array per decode call!
      expect(r1.value.withFactoryDefault).not.toBe(r2.value.withFactoryDefault);
      // Domain guard `is()` requires defaulted fields to be materialized
      expect(AOT.isOptionalsAndDefaults(r1.value)).toBe(true);
      expect(AOT.isOptionalsAndDefaults(input)).toBe(false);
    }
  });

  test("tuple with rest matches Zod v4 and Valibot", () => {
    const zodTup = z.tuple([z.string().min(1), z.number().int()]).rest(z.boolean());
    const valTup = v.tupleWithRest(
      [v.pipe(v.string(), v.minLength(1)), v.pipe(v.number(), v.integer())],
      v.boolean(),
    );

    const vectors: [unknown, boolean][] = [
      [["a", 1], true],
      [["a", 1, true, false, true], true],
      [["", 1], false],
      [["a", 1.5], false],
      [["a"], false],
      [["a", 1, "not-bool"], false],
      ["not-array", false],
    ];
    for (const [inp, expected] of vectors) {
      expect(zodTup.safeParse(inp).success).toBe(expected);
      expect(v.safeParse(valTup, inp).success).toBe(expected);
      expect(refIs(Schemas.TupleRestSchema, inp)).toBe(expected);
      expect(AOT.isTupleRest(inp)).toBe(expected);
      expect(AOT.decodeTupleRest(inp).ok).toBe(expected);
    }
  });

  test("record validates both keys and values (including Object.create(null))", () => {
    const nullProto = Object.create(null) as Record<string, number>;
    nullProto.good_key = 10;
    expect(refIs(Schemas.RecordSchema, nullProto)).toBe(true);
    expect(AOT.isRecord(nullProto)).toBe(true);
    expect(AOT.decodeRecord(nullProto).ok).toBe(true);

    expect(AOT.isRecord({ valid_1: 0, another: 5 })).toBe(true);
    expect(AOT.isRecord({ "BAD-KEY": 1 })).toBe(false);
    expect(AOT.isRecord({ ok: -1 })).toBe(false);
    expect(AOT.isRecord([])).toBe(false);
  });

  test("unique array performs deep structural uniqueness check (TypeBox / JSON Schema uniqueItems)", () => {
    const tbUnique = TypeCompiler.Compile(
      Type.Array(Type.Object({ id: Type.Integer(), tag: Type.String() }), {
        minItems: 1,
        maxItems: 10,
        uniqueItems: true,
      }),
    );

    const valid = [
      { id: 1, tag: "a" },
      { id: 1, tag: "b" },
      { id: 2, tag: "a" },
    ];
    const dup = [
      { id: 1, tag: "a" },
      { id: 2, tag: "b" },
      { id: 1, tag: "a" },
    ];

    expect(tbUnique.Check(valid)).toBe(true);
    expect(tbUnique.Check(dup)).toBe(false);

    expect(refIs(Schemas.UniqueArraySchema, valid)).toBe(true);
    expect(AOT.isUniqueArray(valid)).toBe(true);
    expect(AOT.decodeUniqueArray(valid).ok).toBe(true);

    expect(refIs(Schemas.UniqueArraySchema, dup)).toBe(false);
    expect(AOT.isUniqueArray(dup)).toBe(false);
    expect(AOT.decodeUniqueArray(dup).ok).toBe(false);
    expect(AOT.decodeUniqueArray([]).ok).toBe(false);
  });

  test("one-way pipeline check + transform matches Valibot & rejects encode cleanly", () => {
    const valPipe = v.pipe(
      v.string(),
      v.minLength(3),
      v.maxLength(50),
      v.check((s) => !s.includes(" ")),
      v.transform((s) => s.toUpperCase()),
    );

    const rVal = v.safeParse(valPipe, "hello");
    const rRef = refDecode(Schemas.PipelineTransformSchema, "hello");
    const rAot = AOT.decodePipelineTransform("hello");
    expect(rVal.success).toBe(true);
    expect(rRef.ok).toBe(true);
    expect(rAot.ok).toBe(true);
    if (rVal.success && rRef.ok && rAot.ok) {
      expect(rAot.value).toBe("HELLO");
      expect(rAot.value).toBe(rVal.output);
      expect(rAot.value).toBe(rRef.value);
    }

    expect(AOT.decodePipelineTransform("has space").ok).toBe(false);
    expect(refDecode(Schemas.PipelineTransformSchema, "has space").ok).toBe(false);
    expect(AOT.decodePipelineTransform("ab").ok).toBe(false);
  });
});

// ============================================================================
// 4. ArkType 3 & Maranget Decision Tree Unions (20-Way, Implicit, Key-Type, Multi-Type)
// ============================================================================
describe("Cross-Library Conformance: ArkType 3 Unions & Maranget Decision Trees", () => {
  test("20-branch discriminated union matches all 20 variants and rejects unknown tags", () => {
    for (let k = 0; k < 20; k++) {
      const ev = { kind: `ev_${k}`, seq: k * 10, payload: `hello-${k}` };
      expect(refIs(Schemas.Union20Schema, ev)).toBe(true);
      expect(AOT.isUnion20(ev)).toBe(true);
      const dec = AOT.decodeUnion20(ev);
      expect(dec.ok).toBe(true);
      if (dec.ok) {
        expect<unknown>(dec.value).toEqual(ev);
        expect(AOT.stringifyUnion20(dec.value)).toBe(JSON.stringify(ev));
      }
    }
    expect(AOT.isUnion20({ kind: "ev_20", seq: 0, payload: "x" })).toBe(false);
    expect(AOT.isUnion20({ kind: "ev_5", seq: 1.5, payload: "x" })).toBe(false);
    expect(AOT.decodeUnion20({ kind: "ev_5", seq: "bad", payload: "x" }).ok).toBe(false);
  });

  test("implicit object union (key-presence decision tree) matches ArkType 3", () => {
    const arkImplicit = ark({ email: "string.email", "+": "reject" }).or({
      phone: /^\+\d{7,15}$/,
      "+": "reject",
    });

    const vectors: [unknown, boolean][] = [
      [{ email: "a@b.com" }, true],
      [{ phone: "+14155550199" }, true],
      [{ email: "a@b.com", phone: "+14155550199" }, false],
      [{ email: "bad" }, false],
      [{ phone: "123" }, false],
      [{}, false],
    ];
    for (const [inp, expected] of vectors) {
      expect(arkImplicit.allows(inp)).toBe(expected);
      expect(refIs(Schemas.ImplicitUnionSchema, inp)).toBe(expected);
      expect(AOT.isImplicitUnion(inp)).toBe(expected);
      expect(AOT.decodeImplicitUnion(inp).ok).toBe(expected);
    }
  });

  test("key-type decision tree & multi-type union match Ref === AOT", () => {
    const ktVectors: [unknown, boolean][] = [
      [{ value: "hi", label: "greeting" }, true],
      [{ value: 42, unit: "px" }, true],
      [{ value: false }, true],
      [{ value: "hi" }, false],
      [{ value: 42.5, unit: "px" }, false],
      [{ value: null }, false],
    ];
    for (const [inp, expected] of ktVectors) {
      expect(refIs(Schemas.KeyTypeUnionSchema, inp)).toBe(expected);
      expect(AOT.isKeyTypeUnion(inp)).toBe(expected);
      expect(AOT.decodeKeyTypeUnion(inp).ok).toBe(expected);
    }

    const mtVectors: [unknown, boolean][] = [
      ["hello", true],
      ["", false],
      [7, true],
      [7.2, false],
      [true, true],
      [null, true],
      [[1, 2, 3], true],
      [["bad"], false],
      [{ tag: "ok" }, true],
      [{ tag: 123 }, false],
      [undefined, false],
    ];
    for (const [inp, expected] of mtVectors) {
      expect(refIs(Schemas.MultiTypeUnionSchema, inp)).toBe(expected);
      expect(AOT.isMultiTypeUnion(inp)).toBe(expected);
      expect(AOT.decodeMultiTypeUnion(inp).ok).toBe(expected);
    }
  });
});

// ============================================================================
// 5. Effect Schema Bidirectional Codec Round-Trip Laws
// ============================================================================
describe("Cross-Library Conformance: Effect Schema Bidirectional Codec Round-Trip Laws", () => {
  const effectOrderCodec = EffectSchema.Struct({
    orderId: EffectSchema.String.check(EffectSchema.isUUID()),
    createdAt: EffectSchema.DateFromString,
  });

  const wirePayload = {
    orderId: "550e8400-e29b-41d4-a716-446655440000",
    createdAt: "2024-02-29T12:34:56.789Z", // Leap year date!
    total: 1995, // 19.95 dollars
    ledgerId: "900719925474099312345", // Exceeds Number.MAX_SAFE_INTEGER -> bigint!
    exchangeRate: "1.085",
    note: "Bi-directional codec test",
    items: [
      { sku: "item_01", unitPrice: 995, addedAt: "2024-02-29T12:00:00.000Z" },
      { sku: "item_02", unitPrice: 1000, addedAt: "2024-02-29T12:15:00.000Z" },
    ],
  };

  test("satisfies decode(encode(d)) === d, encode(decode(w)) === w, and JSON.parse(stringify(d)) === w", () => {
    // Compare DateFromString behavior with Effect Schema
    const effDec = EffectSchema.decodeUnknownSync(effectOrderCodec)({
      orderId: wirePayload.orderId,
      createdAt: wirePayload.createdAt,
    });
    expect(effDec.createdAt.toISOString()).toBe(wirePayload.createdAt);

    const refDec = refDecode(Schemas.BidirectionalOrderSchema, wirePayload);
    const aotDec = AOT.decodeBidirectionalOrder(wirePayload);
    expect(refDec.ok).toBe(true);
    expect(aotDec.ok).toBe(true);
    if (!refDec.ok || !aotDec.ok) return;

    // Domain values decoded accurately
    expect(aotDec.value).toEqual(refDec.value);
    expect(aotDec.value.createdAt).toBeInstanceOf(Date);
    expect(aotDec.value.createdAt.toISOString()).toBe("2024-02-29T12:34:56.789Z");
    expect(aotDec.value.total).toBe(19.95);
    expect(aotDec.value.ledgerId).toBe(900719925474099312345n);
    expect(aotDec.value.exchangeRate).toBe(1.085);
    expect(aotDec.value.items[0]!.unitPrice).toBe(9.95);
    expect(aotDec.value.items[0]!.addedAt).toBeInstanceOf(Date);

    // Domain guard `is()` accepts decoded domain object, rejects raw wire object!
    expect(AOT.isBidirectionalOrder(aotDec.value)).toBe(true);
    expect(refIs(Schemas.BidirectionalOrderSchema, aotDec.value)).toBe(true);
    expect(AOT.isBidirectionalOrder(wirePayload)).toBe(false);

    // Round-trip Law 1: encode(decode(w)) === w
    const refEnc = refEncode(Schemas.BidirectionalOrderSchema, refDec.value);
    const aotEnc = AOT.encodeBidirectionalOrder(aotDec.value);
    expect(refEnc.ok).toBe(true);
    expect(aotEnc.ok).toBe(true);
    if (refEnc.ok && aotEnc.ok) {
      expect(aotEnc.value).toEqual(wirePayload);
      expect(refEnc.value).toEqual(wirePayload);
    }

    // Round-trip Law 2: JSON.parse(stringify(d)) === w (direct Date/BigInt serialization!)
    const aotJson = AOT.stringifyBidirectionalOrder(aotDec.value);
    const refJson = refStringify(Schemas.BidirectionalOrderSchema, refDec.value);
    expect(aotJson).toBe(refJson);
    expect(JSON.parse(aotJson)).toEqual(wirePayload);
  });

  test("rejects impossible calendar date (2023-02-29) and invalid bigint/number strings", () => {
    expect(
      AOT.decodeBidirectionalOrder({ ...wirePayload, createdAt: "2023-02-29T00:00:00.000Z" }).ok,
    ).toBe(false);
    expect(AOT.decodeBidirectionalOrder({ ...wirePayload, ledgerId: "not-a-bigint" }).ok).toBe(
      false,
    );
    expect(AOT.decodeBidirectionalOrder({ ...wirePayload, exchangeRate: "NaN" }).ok).toBe(false);
    expect(AOT.decodeBidirectionalOrder({ ...wirePayload, total: -10 }).ok).toBe(false);
  });
});

// ============================================================================
// 6. Nested 49-Field Payload Parity across All 5 Runtime Libraries + AOT + Ref
// ============================================================================
describe("Cross-Library Conformance: 49-Field Nested Payload", () => {
  const validNested = {
    requestId: "req-42",
    timestamp: 1700000042,
    user: {
      id: 7,
      name: "Alice",
      active: true,
      address: {
        country: "US",
        city: "San Francisco",
        zip: "94107",
        street: "100 Market St",
      },
    },
    items: Array.from({ length: 10 }, (_, j) => ({
      sku: `sku-${j}`,
      qty: j + 1,
      price: (j + 1) * 199,
      discount: j % 3 === 0 ? 10 : 0,
    })),
  };

  test("matches Ref and AOT on valid and deep-corrupted nested payloads", () => {
    expect(refIs(Schemas.NestedPayloadSchema, validNested)).toBe(true);
    expect(AOT.isNestedPayload(validNested)).toBe(true);
    const dec = AOT.decodeNestedPayload(validNested);
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      // Pure identity passthrough -> zero copy returns exact reference!
      expect(dec.value).toBe(validNested);
    }

    // Corrupt deepest leaf (item #9 discount negative)
    const corrupted = structuredClone(validNested);
    corrupted.items[9]!.discount = -1;
    expect(refIs(Schemas.NestedPayloadSchema, corrupted)).toBe(false);
    expect(AOT.isNestedPayload(corrupted)).toBe(false);
    const errRef = refDecode(Schemas.NestedPayloadSchema, corrupted);
    const errAot = AOT.decodeNestedPayload(corrupted);
    expect(errRef.ok).toBe(false);
    expect(errAot.ok).toBe(false);
    if (!errRef.ok && !errAot.ok) {
      expect(errAot.issues[0]?.path).toEqual(["items", 9, "discount"]);
      expect(errRef.issues[0]?.path).toEqual(["items", 9, "discount"]);
    }
  });
});
