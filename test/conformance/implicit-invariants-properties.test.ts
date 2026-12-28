import { describe, expect, test } from "bun:test";
import { diffSchemas } from "../../src/audit/index.ts";
import { NodeInterner } from "../../src/compiler/codegen/intern.ts";
import { analyzeSchema } from "../../src/compiler/index.ts";
import { classifyRootTags, type RootTypeTag } from "../../src/compiler/mid/decision-tree.ts";
import { isNodeStringEscapeFree } from "../../src/compiler/mid/escape-free.ts";
import { normalizeGraph } from "../../src/compiler/mid/normalize.ts";
import {
  fromJsonSchema,
  s,
  toJsonSchema,
  type AnySchema,
  type EncodableSchema,
  type Issue,
  type Result,
} from "../../src/index.ts";
import type { IRNode } from "../../src/ir/ast.ts";
import { collectIrDeps } from "../../src/ir/deps.ts";
import {
  BUILTIN_FORMAT_META,
  ESCAPE_FREE_FORMATS,
  type BuiltinFormat,
} from "../../src/ir/format-patterns.ts";
import { isMimeCovered, normalizeMimeList } from "../../src/ir/mime.ts";
import { JSON_SCHEMA_TO_IR_FORMAT } from "../../src/json-schema/shared.ts";
import { decodeNode } from "../../src/ref/convert.ts";
import {
  refDecode,
  refEncode,
  refIs,
  refStringify,
  refValidateStringify,
} from "../../src/ref/index.ts";
import { refIsNode } from "../../src/ref/is.ts";
import { deepEqual, hasUniqueItems, mergeIntersect } from "../../src/runtime/equality.ts";
import { matchesMime } from "../../src/runtime/mime.ts";
import { compileAndLoadAot, createRng, pick } from "./property-support.ts";

class SampleClass {
  constructor(readonly n: number) {}
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    if (
      !(value instanceof Date) &&
      !(value instanceof Map) &&
      !(value instanceof Set) &&
      !(value instanceof Uint8Array) &&
      !(value instanceof Blob)
    ) {
      for (const k of Object.keys(value)) {
        deepFreeze((value as Record<string, unknown>)[k], seen);
      }
      Object.freeze(value);
    }
  }
  return value;
}

function runtimeTagOf(v: unknown): RootTypeTag {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) return "array";
  switch (typeof v) {
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "bigint":
      return "bigint";
    case "string":
      return "string";
    case "object":
      return "object";
    default:
      return "any";
  }
}

// ============================================================================
// Implicit Invariants II-2 & II-3: Universal 36-Kind IR Parity (bun + v8) & Zero Input Mutation
// ============================================================================
describe("Implicit Invariants II-2 & II-3: All 36 IR Kinds Parity (Ref === AOT bun === AOT v8) & Zero Input Mutation", () => {
  test("every one of the 36 IR node kinds matches across Ref, AOT(bun), AOT(v8) and never mutates frozen inputs", async () => {
    interface RecNode {
      readonly v: number;
      readonly next: RecNode | null;
    }
    const Rec = s.recursive<RecNode>(
      (self) => s.object({ v: s.int(), next: self.nullable() }),
      "All36Rec",
    );

    const schemas: Record<
      string,
      { schema: AnySchema; valid: readonly unknown[]; invalid: readonly unknown[] }
    > = {
      K_string: {
        schema: s.string({ min: 1, max: 5 }),
        valid: ["a", "hello"],
        invalid: ["", "toolong", 1],
      },
      K_number: {
        schema: s.number({ min: 0, max: 10 }),
        valid: [0, 5.5, 10],
        invalid: [-1, 11, Number.NaN, "5"],
      },
      K_boolean: { schema: s.boolean(), valid: [true, false], invalid: [0, "true", null] },
      K_bigint: { schema: s.bigint({ min: 0n }), valid: [0n, 99n], invalid: [-1n, 0, "0"] },
      K_date: {
        schema: s.date(),
        valid: [new Date("2026-01-01T00:00:00.000Z")],
        invalid: [new Date(Number.NaN), "2026-01-01"],
      },
      K_blob: {
        schema: s.blob({ minSize: 1 }),
        valid: [new Blob(["a"])],
        invalid: [new Blob([]), "a"],
      },
      K_uint8array: {
        schema: s.uint8Array({ min: 1 }),
        valid: [new Uint8Array([1])],
        invalid: [new Uint8Array([]), [1]],
      },
      K_symbol: { schema: s.symbol(), valid: [Symbol("ok")], invalid: ["sym", null] },
      K_null: { schema: s.null(), valid: [null], invalid: [undefined, false] },
      K_undefined: { schema: s.undefined(), valid: [undefined], invalid: [null, 0] },
      K_unknown: { schema: s.unknown(), valid: [1, "a", null, { k: 1 }], invalid: [] },
      K_never: { schema: s.never(), valid: [], invalid: [null, undefined, 0, ""] },
      K_literal: { schema: s.literal("lit"), valid: ["lit"], invalid: ["LIT", 1] },
      K_enum: { schema: s.enum(["a", 1] as const), valid: ["a", 1], invalid: ["1", "b"] },
      K_object: {
        schema: s.object({ a: s.int(), opt: s.string().optional() }),
        valid: [{ a: 1 }, { a: 2, opt: "x", drop: 9 }],
        invalid: [{ a: "no" }, []],
      },
      K_array: {
        schema: s.array(s.int(), { min: 1, unique: true }),
        valid: [[1, 2]],
        invalid: [[], [1, 1], ["a"]],
      },
      K_tuple: {
        schema: s.tuple([s.string(), s.int()], s.boolean()),
        valid: [
          ["a", 1],
          ["a", 1, true],
        ],
        invalid: [["a"], ["a", 1, "no"]],
      },
      K_record: {
        schema: s.record(s.asciiId(), s.int(), { minProps: 1 }),
        valid: [{ a_1: 5 }],
        invalid: [{}, { "bad key": 5 }],
      },
      K_map: {
        schema: s.map(s.string(), s.int(), { min: 1 }),
        valid: [new Map([["k", 1]])],
        invalid: [new Map(), { k: 1 }],
      },
      K_set: {
        schema: s.set(s.int(), { min: 1 }),
        valid: [new Set([1, 2])],
        invalid: [new Set(), [1]],
      },
      K_optional: { schema: s.string().optional(), valid: ["a", undefined], invalid: [null, 1] },
      K_nullable: { schema: s.int().nullable(), valid: [1, null], invalid: [undefined, "1"] },
      K_undefinable: {
        schema: s.boolean().undefinable(),
        valid: [true, undefined],
        invalid: [null, 1],
      },
      K_default: { schema: s.int().default(7), valid: [3, undefined], invalid: ["3", null] },
      K_catch: { schema: s.int().catch(0), valid: [3, "fallback", null], invalid: [] },
      K_readonly: {
        schema: s.object({ x: s.int() }).readonly(),
        valid: [{ x: 1 }],
        invalid: [{ x: "no" }],
      },
      K_refine: {
        schema: s.int().refine((n) => n % 2 === 0, "even"),
        valid: [0, 4],
        invalid: [1, 3, "2"],
      },
      K_transform: {
        schema: s
          .string()
          .trim()
          .transform(s.int(), (v) => v.length),
        valid: ["  abc  "],
        invalid: [123],
      },
      K_codec: { schema: s.codec.intString({ min: 0 }), valid: ["42"], invalid: ["-1", "1.5", 42] },
      K_union: { schema: s.union([s.int(), s.string()]), valid: [1, "a"], invalid: [true, null] },
      K_xor: {
        schema: s.xor([s.object({ a: s.int() }), s.object({ b: s.int() })]),
        valid: [{ a: 1 }, { b: 2 }],
        invalid: [{ a: 1, b: 2 }, {}],
      },
      K_conditional: {
        schema: s.when(s.string(), { then: s.string({ min: 2 }), else: s.int() }),
        valid: ["ok", 5],
        invalid: ["a", true],
      },
      K_intersection: {
        schema: s.intersection(s.object({ a: s.int() }), s.object({ b: s.string() })),
        valid: [{ a: 1, b: "x" }],
        invalid: [{ a: 1 }, { b: "x" }],
      },
      K_lazy: {
        schema: Rec,
        valid: [{ v: 1, next: { v: 2, next: null } }],
        invalid: [{ v: 1, next: { v: "bad", next: null } }],
      },
      K_instanceof: {
        schema: s.instanceOf(SampleClass),
        valid: [new SampleClass(1)],
        invalid: [{ n: 1 }, null],
      },
      K_custom: {
        schema: s.custom<number>("pos", (v): v is number => typeof v === "number" && v > 0),
        valid: [5],
        invalid: [0, -1, "5"],
      },
    };

    // Confirm all 36 distinct IR kinds are present in the schema table!
    const coveredKinds = new Set(Object.values(schemas).map((entry) => entry.schema.__ir.kind));
    expect(coveredKinds.size).toBe(36);

    const schemaMap = Object.fromEntries(Object.entries(schemas).map(([k, v]) => [k, v.schema]));
    const bunAot = await compileAndLoadAot(schemaMap, { targetEngine: "bun" });
    const v8Aot = await compileAndLoadAot(schemaMap, { targetEngine: "v8" });

    const nonJsonStringifyKinds = new Set(["bigint", "blob", "uint8array"]);
    try {
      for (const [name, { schema, valid, invalid }] of Object.entries(schemas)) {
        const aotBunIs = bunAot.mod[`is${name}`] as (v: unknown) => boolean;
        const aotV8Is = v8Aot.mod[`is${name}`] as (v: unknown) => boolean;
        const aotBunDec = bunAot.mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        const aotV8Dec = v8Aot.mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        const aotBunEnc = bunAot.mod[`encode${name}`] as
          ((v: unknown) => Result<unknown>) | undefined;
        const aotV8Enc = v8Aot.mod[`encode${name}`] as
          ((v: unknown) => Result<unknown>) | undefined;
        const aotBunStr = bunAot.mod[`stringify${name}`] as (v: unknown) => string;
        const aotV8Str = v8Aot.mod[`stringify${name}`] as (v: unknown) => string;
        const aotBunVs = bunAot.mod[`validateStringify${name}`] as (v: unknown) => Result<string>;
        const aotV8Vs = v8Aot.mod[`validateStringify${name}`] as (v: unknown) => Result<string>;

        for (const raw of [...valid, ...invalid]) {
          const inp = deepFreeze(raw);
          const rIs = refIs(schema, inp);
          expect(aotBunIs(inp), `${name} bun is`).toBe(rIs);
          expect(aotV8Is(inp), `${name} v8 is`).toBe(rIs);

          const rDec = refDecode(schema, inp);
          expect(aotBunDec(inp), `${name} bun dec`).toEqual(rDec);
          expect(aotV8Dec(inp), `${name} v8 dec`).toEqual(rDec);

          if (rDec.ok) {
            // Decode -> is law: decoded output is a valid domain value!
            expect(refIs(schema, rDec.value), `${name} decode->is`).toBe(true);

            // Decode -> encode -> decode round-trip on encodable schemas
            if (aotBunEnc && aotV8Enc) {
              const rEnc = refEncode(schema as EncodableSchema, rDec.value as never);
              expect(aotBunEnc(rDec.value), `${name} bun enc`).toEqual(rEnc);
              expect(aotV8Enc(rDec.value), `${name} v8 enc`).toEqual(rEnc);
              if (rEnc.ok && schema.__ir.kind !== "default" && schema.__ir.kind !== "catch") {
                expect(refDecode(schema, rEnc.value), `${name} roundtrip`).toEqual(rDec);
              }
            }

            if (!nonJsonStringifyKinds.has(schema.__ir.kind)) {
              const rStr = refStringify(schema, rDec.value);
              expect(aotBunStr(rDec.value), `${name} bun str`).toBe(rStr);
              expect(aotV8Str(rDec.value), `${name} v8 str`).toBe(rStr);
              const rVs = refValidateStringify(schema, rDec.value);
              expect(aotBunVs(rDec.value), `${name} bun vs`).toEqual(rVs);
              expect(aotV8Vs(rDec.value), `${name} v8 vs`).toEqual(rVs);
            }
          } else {
            expect(rDec.issues.length, `${name} non-empty issues`).toBeGreaterThan(0);
          }
        }
      }
    } finally {
      await bunAot.cleanup();
      await v8Aot.cleanup();
    }
  });
});

// ============================================================================
// Implicit Invariant II-4 & Lane 1 Invariants #1, #15:
// normalizeGraph semantics + dep-order preservation, classifyRootTags soundness, NodeInterner
// ============================================================================
describe("Implicit Invariant II-4: Normalization, Dep Alignment, classifyRootTags & NodeInterner", () => {
  test("normalizeGraph preserves refIsNode, decodeNode (ok/value/issues), and collectIrDeps order", () => {
    const fnRef = (n: number) => n > 0;
    const fnTrans = (str: string) => str.length;
    const schemas: readonly AnySchema[] = [
      s.union([s.union([s.int(), s.string()]), s.boolean(), s.never()]),
      s.union([s.literal("a"), s.literal("b"), s.literal("c")]),
      s.object({
        a: s.int().refine(fnRef, "pos"),
        b: s.string().transform(s.int(), fnTrans),
        c: s.union([s.never(), s.literal(1), s.literal(2)]),
      }),
      s.intersection(s.object({ x: s.int() }), s.object({ y: s.string().default("ok") })),
    ];
    const inputs: readonly unknown[] = [
      1,
      -1,
      "a",
      "b",
      "z",
      true,
      null,
      { a: 5, b: "hi", c: 1 },
      { a: -1, b: "hi", c: 3 },
      { x: 1 },
      { x: 1, y: "v" },
    ];

    for (const schema of schemas) {
      const orig = schema.__ir;
      const norm = normalizeGraph(orig, { rejectReDoS: false }).root;
      const origDeps = collectIrDeps(orig);
      const normDeps = collectIrDeps(norm);
      expect(normDeps).toEqual(origDeps);

      for (const inp of inputs) {
        expect(refIsNode(norm, inp, 0, 64)).toBe(refIsNode(orig, inp, 0, 64));
        const i1: Issue[] = [];
        const i2: Issue[] = [];
        const r1 = decodeNode(orig, inp, [], i1, 0, 64);
        const r2 = decodeNode(norm, inp, [], i2, 0, 64);
        expect(r2).toEqual(r1);
        expect(i2).toEqual(i1);
      }
    }
  });

  test("classifyRootTags(node, side) is a sound overapproximation of accepted runtime tags", () => {
    const schemas: readonly AnySchema[] = [
      s.string(),
      s.int(),
      s.boolean(),
      s.bigint(),
      s.null(),
      s.undefined(),
      s.literal(42),
      s.enum(["a", 1] as const),
      s.object({ a: s.int() }),
      s.array(s.int()),
      s.tuple([s.string()]),
      s.record(s.string(), s.int()),
      s.string().nullable(),
      s.int().undefinable(),
      s.int().default(1),
      s.int().catch(1),
      s.codec.isoDateTime(),
      s.codec.stringBool(),
      s.coerce.int(),
      s.coerce.boolean(),
      s.string().transform(s.int(), (x) => x.length),
      s.union([s.string(), s.int()]),
      s.xor([s.boolean(), s.null()]),
      s.intersection(s.object({ a: s.int() }), s.object({ b: s.string() })),
      s.when(s.string(), { then: s.string(), else: s.int() }),
    ];
    const probeValues: readonly unknown[] = [
      null,
      undefined,
      true,
      false,
      0,
      1,
      42,
      10n,
      "",
      "a",
      "true",
      "42",
      "2026-01-01T00:00:00.000Z",
      [],
      ["a"],
      [1],
      {},
      { a: 1 },
      { a: 1, b: "x" },
      new Date("2026-01-01T00:00:00.000Z"),
    ];

    for (const schema of schemas) {
      const wireTags = classifyRootTags(schema.__ir, "wire");
      const domTags = classifyRootTags(schema.__ir, "domain");
      for (const v of probeValues) {
        const tag = runtimeTagOf(v);
        if (refDecode(schema, v).ok && !wireTags.includes("any")) {
          expect(wireTags).toContain(tag);
        }
        if (refIs(schema, v) && !domTags.includes("any")) {
          expect(domTags).toContain(tag);
        }
      }
    }
  });

  test("NodeInterner distinguishes static vs factory default/catch and depth-aware vs unary refine", () => {
    const fn = () => 1;
    const pred = (_v: unknown) => true;
    const depIndex = new Map<unknown, number>([
      [fn, 0],
      [pred, 1],
    ]);
    const interner = new NodeInterner(depIndex);
    const base: IRNode = { kind: "unknown" };

    const defStatic: IRNode = { kind: "default", inner: base, defaultValue: fn, isFactory: false };
    const defFactory: IRNode = { kind: "default", inner: base, defaultValue: fn, isFactory: true };
    expect(interner.nodeKey(defStatic)).not.toBe(interner.nodeKey(defFactory));

    const catchStatic: IRNode = { kind: "catch", inner: base, fallbackValue: fn, isFactory: false };
    const catchFactory: IRNode = { kind: "catch", inner: base, fallbackValue: fn, isFactory: true };
    expect(interner.nodeKey(catchStatic)).not.toBe(interner.nodeKey(catchFactory));

    const refUnary: IRNode = { kind: "refine", inner: base, check: { id: "c", fn: pred } };
    const refDepth: IRNode = {
      kind: "refine",
      inner: base,
      check: { id: "c", fn: pred, usesDepth: true },
    };
    expect(interner.nodeKey(refUnary)).not.toBe(interner.nodeKey(refDepth));
  });
});

// ============================================================================
// Implicit Invariants II-5 & II-6: Formats, URL Oracle, s.json(), MIME Subsumption
// ============================================================================
describe("Implicit Invariants II-5 & II-6: Format Registry, URL Oracle, s.json(), MIME Algebra", () => {
  test("JSON_SCHEMA_TO_IR_FORMAT covers every format in BUILTIN_FORMAT_META and escape-free formats never need JSON escaping", () => {
    for (const fmt of Object.keys(BUILTIN_FORMAT_META) as BuiltinFormat[]) {
      const jsFmt = BUILTIN_FORMAT_META[fmt].jsonSchemaFormat ?? fmt;
      expect(JSON_SCHEMA_TO_IR_FORMAT[jsFmt]).toBe(fmt);
    }

    const formatSamples: Record<BuiltinFormat, string> = {
      email: "user@example.com",
      uuid: "550e8400-e29b-41d4-a716-446655440000",
      "iso-date": "2026-06-15",
      "iso-datetime": "2026-06-15T12:34:56.789Z",
      "iso-time": "12:34:56.789Z",
      url: "https://example.com/a?b=1",
      "ascii-id": "user_01-ok",
      ipv4: "192.168.0.1",
      ipv6: "2001:db8::1",
      ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      base64: "SGVsbG8=",
      base64url: "SGVsbG8",
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
      cuid2: "cl9v8x2y3000008l54h8g9b2d",
      nanoid: "V1StGXR8_Z5jdHi6B-myT",
      "hex-color": "#ff00aa",
      mac: "00:1A:2B:3C:4D:5E",
      e164: "+14155550199",
    };

    for (const fmt of ESCAPE_FREE_FORMATS) {
      const sample = formatSamples[fmt];
      expect(s.string({ format: fmt }).is(sample), fmt).toBe(true);
      expect(JSON.stringify(sample), fmt).toBe(`"${sample}"`);
    }
  });

  test("s.url() matches independent WHATWG URL oracle across generated URLs", () => {
    const Url = s.url();
    const oracle = (raw: string): boolean => {
      if (raw.length === 0) return false;
      for (let i = 0; i < raw.length; i++) {
        const c = raw.charCodeAt(i);
        if (c <= 0x20 || c === 0x7f) return false;
      }
      try {
        const u = new URL(raw);
        return (u.protocol === "http:" || u.protocol === "https:") && u.hostname.length > 0;
      } catch {
        return false;
      }
    };
    const candidates = [
      "https://example.com",
      "http://localhost:8080/path?q=1#hash",
      "https://sub.domain.org:443/a/b",
      "https://[::1]:8080/",
      "ftp://example.com/file",
      "javascript:alert(1)",
      "https://example.com/with space",
      "https://",
      "http://",
      "not a url",
      "https://example.com/\tbad",
      "",
    ];
    for (const c of candidates) {
      expect(Url.is(c), c).toBe(oracle(c));
    }
  });

  test("s.json() accepts arbitrary nested plain JSON trees and rejects non-JSON objects/primitives", () => {
    const Json = s.json();
    const rng = createRng(0x1504);
    const genJson = (depth: number): unknown => {
      if (depth > 3) return pick(rng, [null, true, false, 0, -42.5, "", "hi"]);
      const k = Math.floor(rng() * 5);
      if (k === 0) return Array.from({ length: Math.floor(rng() * 4) }, () => genJson(depth + 1));
      if (k === 1) {
        const obj: Record<string, unknown> =
          rng() < 0.3 ? (Object.create(null) as Record<string, unknown>) : {};
        for (let i = 0; i < Math.floor(rng() * 4); i++) obj[`k${i}`] = genJson(depth + 1);
        return obj;
      }
      return pick(rng, [null, true, false, 123, "str"]);
    };
    for (let i = 0; i < 60; i++) {
      expect(Json.is(genJson(0))).toBe(true);
    }
    const nonJson: readonly unknown[] = [
      undefined,
      1n,
      Symbol("s"),
      Number.NaN,
      Infinity,
      -Infinity,
      new Date(),
      new Map(),
      new Set(),
      /re/,
      new SampleClass(1),
      new Uint8Array([1]),
      { ok: [new Date()] },
    ];
    for (const bad of nonJson) {
      expect(Json.is(bad)).toBe(false);
    }
  });

  test("MIME subsumption (isMimeCovered) is reflexive, transitive, and sound w.r.t. matchesMime", () => {
    const patterns = [
      "*/*",
      "image/*",
      "text/*",
      "image/png",
      "image/jpeg",
      "text/plain",
      "application/json",
    ];
    const actuals = [
      "image/png",
      "image/png; charset=utf-8",
      "IMAGE/JPEG",
      "text/plain; charset=utf-8",
      "text/html",
      "application/json",
      "video/mp4",
      "",
    ];
    for (const a of patterns) {
      const normA = normalizeMimeList([a]);
      expect(isMimeCovered(normA[0]!, normA)).toBe(true); // reflexive
      for (const b of patterns) {
        const normB = normalizeMimeList([b]);
        if (isMimeCovered(normA[0]!, normB)) {
          // Soundness: every concrete MIME matched by A MUST be matched by B!
          for (const actual of actuals) {
            if (matchesMime(actual, normA)) {
              expect(matchesMime(actual, normB), `${actual}: ${a} <= ${b}`).toBe(true);
            }
          }
          // Transitivity
          for (const c of patterns) {
            const normC = normalizeMimeList([c]);
            if (isMimeCovered(normB[0]!, normC)) {
              expect(isMimeCovered(normA[0]!, normC), `${a} <= ${b} <= ${c}`).toBe(true);
            }
          }
        }
      }
    }
  });
});

// ============================================================================
// Implicit Invariant II-8: deepEqual, hasUniqueItems, mergeIntersect Algebra
// ============================================================================
describe("Implicit Invariant II-8: deepEqual, hasUniqueItems & mergeIntersect Algebra", () => {
  test("deepEqual satisfies equivalence relation & hasUniqueItems matches O(n^2) deepEqual oracle", () => {
    const pool: readonly unknown[] = [
      0,
      -0,
      1,
      Number.NaN,
      1n,
      "a",
      true,
      null,
      undefined,
      new Date(1000),
      new Date(Number.NaN),
      /a/gi,
      /a/g,
      new Uint8Array([1, 2]),
      new Uint8Array([1, 3]),
      [1, 2],
      { a: 1, b: 2 },
      Object.assign(Object.create(null), { a: 1, b: 2 }),
      new Set([1, 2]),
      new Set([2, 1]),
      new Map([["k", 1]]),
    ];

    for (let i = 0; i < pool.length; i++) {
      expect(deepEqual(pool[i], pool[i])).toBe(true);
      for (let j = 0; j < pool.length; j++) {
        const ij = deepEqual(pool[i], pool[j]);
        expect(deepEqual(pool[j], pool[i])).toBe(ij);
        if (ij) {
          for (let k = 0; k < pool.length; k++) {
            expect(deepEqual(pool[i], pool[k])).toBe(deepEqual(pool[j], pool[k]));
          }
        }
      }
    }

    // hasUniqueItems fast-path vs slow-path parity across lengths 0..40
    const rng = createRng(0x011a);
    const oracleUnique = (arr: readonly unknown[]): boolean => {
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          if (deepEqual(arr[i], arr[j])) return false;
        }
      }
      return true;
    };
    for (let t = 0; t < 80; t++) {
      const len = t < 20 ? t : 16 + Math.floor(rng() * 25);
      const arr = Array.from({ length: len }, () => pick(rng, pool));
      expect(hasUniqueItems(arr)).toBe(oracleUnique(arr));
    }

    // mergeIntersect algebra
    expect(mergeIntersect({ a: 1, nested: { x: 1 } }, { b: 2, nested: { y: 2 } })).toEqual({
      ok: true,
      value: { a: 1, b: 2, nested: { x: 1, y: 2 } },
    });
    expect(mergeIntersect({ a: 1 }, { a: 2 }).ok).toBe(false);
    expect(mergeIntersect([1, 2], [1, 2])).toEqual({ ok: true, value: [1, 2] });
    expect(mergeIntersect([1, 2], [1, 3]).ok).toBe(false);
  });
});

// ============================================================================
// Implicit Invariants II-9, II-11, II-12:
// TemplateLiteral Escape-Free & JSON Schema Overapproximation, llm-strict, diffSchemas Reflexivity + Soundness
// ============================================================================
describe("Implicit Invariants II-9, II-11, II-12: TemplateLiteral, llm-strict, diffSchemas Reflexivity & Soundness", () => {
  test("TemplateLiteral escape-free soundness and toJsonSchema overapproximation", () => {
    const templates: readonly { schema: AnySchema; samples: readonly string[] }[] = [
      {
        schema: s.templateLiteral(["usr_", s.int({ min: 1, max: 99 }), "_", s.enum(["a", "b"])]),
        samples: ["usr_1_a", "usr_42_b", "usr_99_a"],
      },
      {
        schema: s.templateLiteral([s.uuid(), ":", s.boolean()]),
        samples: [
          "550e8400-e29b-41d4-a716-446655440000:true",
          "550e8400-e29b-41d4-a716-446655440000:false",
        ],
      },
      {
        schema: s.templateLiteral([
          "v",
          s.number({ min: 0, max: 10 }),
          "-",
          s.string({ min: 1, max: 4 }),
        ]),
        samples: ["v1.5-ok", 'v0-a"b'],
      },
    ];

    for (const { schema, samples } of templates) {
      const escFree = isNodeStringEscapeFree(schema.__ir);
      const exported = toJsonSchema(schema);
      const imported = fromJsonSchema(exported);
      for (const str of samples) {
        if (refIs(schema, str)) {
          if (escFree) {
            expect(JSON.stringify(str)).toBe(`"${str}"`);
          }
          // JSON Schema pattern must overapproximate: every valid template string is accepted!
          expect(imported.is(str), str).toBe(true);
        }
      }
    }
  });

  test("toJsonSchema llm-strict enforces closed objects, full required arrays, and JSON serializability", () => {
    const Nested = s
      .object({
        req: s.string().describe("req"),
        opt: s.int().optional().describe("opt"),
        child: s.object({ x: s.boolean(), y: s.string().optional() }).describe("child"),
        arr: s.array(s.object({ k: s.string() })).describe("arr"),
      })
      .describe("root");

    const llmSchema = toJsonSchema(Nested, { target: "llm-strict" });
    expect(() => JSON.stringify(llmSchema)).not.toThrow();

    const checkLlmObjects = (node: unknown): void => {
      if (node === null || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const it of node) checkLlmObjects(it);
        return;
      }
      const rec = node as Record<string, unknown>;
      if (rec.type === "object" && rec.properties && typeof rec.properties === "object") {
        expect(rec.additionalProperties).toBe(false);
        const propKeys = Object.keys(rec.properties).sort();
        const reqKeys = ((rec.required as string[]) ?? []).slice().sort();
        expect(reqKeys).toEqual(propKeys);
      }
      for (const v of Object.values(rec)) checkLlmObjects(v);
    };
    checkLlmObjects(llmSchema);
  });

  test("diffSchemas(S, S) is universally reflexive across all 36 IR kinds and compatible diffs satisfy witness soundness", () => {
    interface R {
      readonly n: number;
      readonly next: R | null;
    }
    const Rec = s.recursive<R>(
      (self) => s.object({ n: s.int(), next: self.nullable() }),
      "DiffRec",
    );

    const all36: readonly AnySchema[] = [
      s.string({ min: 1, max: 8, format: "ascii-id" }),
      s.number({ min: 0, max: 10, multipleOf: 0.5 }),
      s.boolean(),
      s.bigint({ min: 0n, max: 10n }),
      s.date({ min: new Date(0), max: new Date(1000) }),
      s.blob({ minSize: 1, maxSize: 10, mime: ["image/*"] }),
      s.uint8Array({ min: 1, max: 8 }),
      s.symbol(),
      s.null(),
      s.undefined(),
      s.unknown(),
      s.never(),
      s.literal("x"),
      s.enum(["a", "b"] as const),
      s.object(
        { a: s.int(), b: s.string().optional() },
        { extraKeys: "reject", minProps: 1, maxProps: 2 },
      ),
      s.array(s.int(), { min: 1, max: 5, unique: true }),
      s.tuple([s.string(), s.int()], s.boolean()),
      s.record(s.asciiId(), s.int(), { minProps: 0, maxProps: 5 }),
      s.map(s.string(), s.int(), { min: 0, max: 5 }),
      s.set(s.int(), { min: 0, max: 5 }),
      s.string().optional(),
      s.int().nullable(),
      s.boolean().undefinable(),
      s.int().default(1),
      s.int().catch(1),
      s.object({ a: s.int() }).readonly(),
      s.int().refine((n) => n > 0, "pos"),
      s.string().trim(),
      s.codec.isoDateTime(),
      s.union([s.int(), s.string()]),
      s.xor([s.object({ a: s.int() }), s.object({ b: s.string() })]),
      s.when(s.string(), { then: s.string(), else: s.int() }),
      s.intersection(s.object({ a: s.int() }), s.object({ b: s.string() })),
      Rec,
      s.instanceOf(SampleClass),
      s.custom<number>("num", (v): v is number => typeof v === "number"),
    ];
    expect(new Set(all36.map((x) => x.__ir.kind)).size).toBe(36);

    for (const schema of all36) {
      const diff = diffSchemas(schema, schema);
      expect(diff.compatible, schema.__ir.kind).toBe(true);
      expect(diff.breaking, schema.__ir.kind).toEqual([]);
      expect(diff.safe, schema.__ir.kind).toEqual([]);
    }

    // Soundness witness check: whenever diffSchemas(A, B).compatible is true, A-valid inputs decode under B!
    const pairs: readonly [AnySchema, AnySchema, readonly unknown[]][] = [
      [s.literal("a"), s.enum(["a", "b"] as const), ["a"]],
      [s.int({ min: 1, max: 5 }), s.number({ min: 0, max: 10 }), [1, 3, 5]],
      [s.email(), s.string(), ["a@b.com"]],
      [
        s.blob({ mime: ["image/png"] }),
        s.blob({ mime: ["image/*"] }),
        [new Blob(["x"], { type: "image/png" })],
      ],
      [
        s.object({ a: s.int() }).strict(),
        s.object({ a: s.int(), b: s.string().optional() }).strict(),
        [{ a: 1 }, { a: 42 }],
      ],
      [s.string(), s.string().nullable(), ["", "hello"]],
      [s.int(), s.union([s.int(), s.string()]), [0, -5, 99]],
    ];
    for (const [before, after, witnesses] of pairs) {
      expect(diffSchemas(before, after).compatible).toBe(true);
      for (const w of witnesses) {
        expect(refDecode(before, w).ok).toBe(true);
        expect(refDecode(after, w).ok).toBe(true);
      }
    }
    expect(analyzeSchema(s.int()).isEncodable).toBe(true);
  });
});
