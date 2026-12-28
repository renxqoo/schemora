import { describe, expect, test } from "bun:test";
import {
  s,
  type AnySchema,
  type EncodableSchema,
  type Issue,
  type Result,
} from "../../src/index.ts";
import type { IRNode } from "../../src/ir/ast.ts";
import { DEFAULT_MAX_DEPTH } from "../../src/ir/depth.ts";
import { decodeNode, encodeNode } from "../../src/ref/convert.ts";
import {
  compileFastDecode,
  compileFastEncode,
  compileFastIs,
  compileFastStringify,
  REF_FAIL,
} from "../../src/ref/fast-plan/index.ts";
import {
  refDecode,
  refEncode,
  refIs,
  refParse,
  refStringify,
  refValidateStringify,
} from "../../src/ref/index.ts";
import { refIsNode } from "../../src/ref/is.ts";
import { refStringifyNode } from "../../src/ref/stringify.ts";
import { compileAndLoadAot, createRng } from "./property-support.ts";

// ============================================================================
// Implicit Invariant II-1: Fast-Plan === Slow-Interpreter === AOT(bun/v8)
// Also covers Bugs 7a9d0e6-1, f5120bb-1, f5120bb-12, H8.6, Bug #5, Bug #7.
// ============================================================================
describe("Implicit Invariant II-1: Fast-Plan === Slow Interpreter === AOT Equivalence", () => {
  test("compileFast{Is,Decode,Encode,Stringify} matches slow ref*Node and AOT(bun/v8) across fast-plan-eligible schemas", async () => {
    const customUndefCodec = s.codec({
      name: "undefToNullTag",
      wire: s.string().nullable(),
      domain: s.string().undefinable(),
      decode: (w) => (w === null ? undefined : w),
      encode: (d) => (d === undefined ? null : d),
    });

    const schemas: Record<string, AnySchema> = {
      // Leaf types + enums of every fast-plan size (1..10)
      LeafStr: s.string({ min: 1, max: 12, startsWith: "a", endsWith: "z" }),
      LeafFmt: s.uuid(),
      LeafNum: s.number({ min: -10, max: 100, multipleOf: 0.5 }),
      LeafInt: s.int({ min: 0, max: 50 }),
      LeafSafeInt: s.safeInt(),
      LeafNonFinite: s.number({ finite: false }),
      LeafBool: s.boolean(),
      LeafNull: s.null(),
      LeafLitStr: s.literal("exact"),
      LeafLitNum: s.literal(42),
      LeafEnum1: s.enum(["only"] as const),
      LeafEnum3: s.enum(["a", "b", "c"] as const),
      LeafEnum8: s.enum([1, 2, 3, 4, "a", "b", "c", "d"] as const),
      LeafDate: s.date(),
      LeafBigInt: s.bigint({ min: 0n, max: 1000n }),
      LeafBytes: s.uint8Array({ min: 1, max: 4 }),

      // Objects: 0..6 fields, strip/reject/passthrough, optional/default, minProps/maxProps, numeric keys
      ObjEmpty: s.object({}),
      ObjStrip: s.object({
        id: s.uuid(),
        count: s.int({ min: 0 }),
        tag: s.enum(["x", "y", "z"] as const),
        note: s.string().optional(),
        flag: s.boolean().default(true),
      }),
      ObjStrict: s
        .object({
          a: s.int(),
          b: s.string(),
          c: s.boolean().optional(),
        })
        .strict(),
      ObjPassthrough: s.object(
        {
          req: s.string(),
          opt: s.int().optional(),
          def: s.string().default(() => "gen"),
        },
        { extraKeys: "passthrough", minProps: 1, maxProps: 4 },
      ),
      ObjNumericKeys: s.object({ "0": s.string(), "1": s.int() }),
      ObjProtoKey: s.object({ ["__proto__"]: s.int(), ok: s.boolean() }),
      ObjUndefCodec: s.object({
        id: s.int(),
        optVal: customUndefCodec.optional(),
        reqVal: customUndefCodec,
      }),

      // Discriminated unions (string/number/boolean/enum tags)
      DiscUnionStr: s.discriminatedUnion("kind", [
        s.object({ kind: s.literal("a"), x: s.int() }),
        s.object({ kind: s.literal("b"), y: s.string(), opt: s.boolean().optional() }),
        s.object({ kind: s.enum(["c1", "c2"] as const), z: s.number() }),
      ]),
      DiscUnionNum: s.discriminatedUnion("code", [
        s.object({ code: s.literal(1), msg: s.string() }),
        s.object({ code: s.literal(2), data: s.array(s.int()) }),
      ]),
      DiscUnionBool: s.discriminatedUnion("ok", [
        s.object({ ok: s.literal(true), value: s.string() }),
        s.object({ ok: s.literal(false), err: s.int() }),
      ]),

      // Arrays (plain, object items, unique, bounded)
      ArrNums: s.array(s.int({ min: 0 }), { min: 1, max: 4 }),
      ArrUnique: s.array(s.string(), { unique: true }),
      ArrObjs: s.array(s.object({ id: s.asciiId(), n: s.int() })),

      // Builtin codecs + builtin string transforms + wrappers
      BuiltinCodecs: s.object({
        dt: s.codec.isoDateTime(),
        d: s.codec.isoDate(),
        ns: s.codec.numberString(),
        is: s.codec.intString(),
        bi: s.codec.bigintString(),
        sb: s.codec.stringBool(),
        js: s.codec.jsonString(s.object({ k: s.int() })),
        ci: s.coerce.int(),
        cn: s.coerce.number(),
        cb: s.coerce.bigint(),
        cbool: s.coerce.boolean(),
        cd: s.coerce.date(),
        cs: s.coerce.string(),
      }),
      StrTransforms: s.object({
        t: s.string().trim(),
        l: s.string().toLowerCase(),
        u: s.string().toUpperCase(),
        chained: s
          .string()
          .trim()
          .toLowerCase()
          .refine((v) => v.length > 0, "nonempty"),
      }),
      Wrappers: s.object({
        nul: s.string().nullable(),
        udf: s.int().undefinable(),
        ro: s.array(s.boolean()).readonly(),
        ref: s.int().refine((n) => n % 2 === 0, "even"),
      }),
    };

    const rng = createRng(0xf457f1a9);
    const bunAot = await compileAndLoadAot(schemas, { targetEngine: "bun" });
    const v8Aot = await compileAndLoadAot(schemas, { targetEngine: "v8" });

    try {
      const inputsBySchema: Record<string, readonly unknown[]> = {
        LeafStr: ["az", "a123z", "a", "bz", "a" + "x".repeat(20) + "z", 123, null, undefined],
        LeafFmt: ["550e8400-e29b-41d4-a716-446655440000", "not-uuid", "", 42, null],
        LeafNum: [0, -10, 100, 0.5, 0.3, -10.5, 100.5, Number.NaN, Infinity, "0", null],
        LeafInt: [0, 50, -1, 51, 1.5, Number.NaN, Infinity, "1"],
        LeafSafeInt: [0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 2, 1.5, "1"],
        LeafNonFinite: [0, Infinity, -Infinity, Number.NaN, "0"],
        LeafBool: [true, false, 0, 1, "true", null],
        LeafNull: [null, undefined, false, 0, "null"],
        LeafLitStr: ["exact", "EXACT", "", null, 1],
        LeafLitNum: [42, 42.0, -42, "42", null],
        LeafEnum1: ["only", "other", 1, null],
        LeafEnum3: ["a", "b", "c", "d", 1, null],
        LeafEnum8: [1, 4, "a", "d", "1", 5, true, null],
        LeafDate: [new Date("2026-01-01T00:00:00.000Z"), new Date(Number.NaN), "2026-01-01", 0],
        LeafBigInt: [0n, 1000n, -1n, 1001n, 0, "0"],
        LeafBytes: [
          new Uint8Array([1, 2]),
          new Uint8Array([]),
          new Uint8Array([1, 2, 3, 4, 5]),
          [1],
        ],
        ObjEmpty: [{}, { extra: 1 }, Object.create(null), [], null, "x"],
        ObjStrip: [
          { id: "550e8400-e29b-41d4-a716-446655440000", count: 3, tag: "x" },
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            count: 3,
            tag: "y",
            note: "hi",
            flag: false,
            extra: 9,
          },
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            count: 0,
            tag: "z",
            note: undefined,
            flag: undefined,
          },
          { id: "bad", count: -1, tag: "nope" },
          Object.assign(
            Object.create({ id: "550e8400-e29b-41d4-a716-446655440000", count: 1, tag: "x" }),
            {},
          ),
          [],
          null,
        ],
        ObjStrict: [
          { a: 1, b: "ok" },
          { a: 1, b: "ok", c: true },
          { a: 1, b: "ok", c: undefined },
          { a: 1, b: "ok", extra: 1 },
          { a: "no", b: "ok" },
          [],
          null,
        ],
        ObjPassthrough: [
          { req: "hi" },
          { req: "hi", opt: 2, def: "x", e1: 1 },
          { req: "hi", opt: 2, e1: 1, e2: 2 },
          { req: "hi", opt: 2, e1: 1, e2: 2, e3: 3 },
          { req: "hi", def: undefined, e1: 1, e2: 2, e3: 3 },
          {},
          null,
        ],
        ObjNumericKeys: [{ "0": "a", "1": 2 }, ["a", 2], { "0": "a", "1": "bad" }, null],
        ObjProtoKey: [
          Object.defineProperty({ ok: true }, "__proto__", { value: 7, enumerable: true }),
          { ok: true },
          null,
        ],
        ObjUndefCodec: [
          { id: 1, reqVal: "a" },
          { id: 2, reqVal: null, optVal: null },
          { id: 3, reqVal: null, optVal: "b" },
          { id: 4, reqVal: undefined },
          { id: 5, reqVal: 123 },
        ],
        DiscUnionStr: [
          { kind: "a", x: 1 },
          { kind: "b", y: "hi", opt: false },
          { kind: "c1", z: 2.5 },
          { kind: "c2", z: -1 },
          { kind: "a", x: "bad" },
          { kind: "unknown" },
          {},
          [],
          null,
        ],
        DiscUnionNum: [
          { code: 1, msg: "ok" },
          { code: 2, data: [1, 2] },
          { code: "1", msg: "wrong-type" },
          { code: 3 },
          null,
        ],
        DiscUnionBool: [
          { ok: true, value: "yes" },
          { ok: false, err: 404 },
          { ok: 1, value: "no" },
          null,
        ],
        ArrNums: [[1, 2], [], [1, 2, 3, 4, 5], [1, -1], [1, 1.5], new Array(2), "not-arr"],
        ArrUnique: [["a", "b"], ["a", "a"], [], [1, 2], null],
        ArrObjs: [
          [],
          [
            { id: "a_1", n: 1 },
            { id: "b_2", n: 2 },
          ],
          [{ id: 'bad"q', n: 1 }],
          "x",
        ],
        BuiltinCodecs: [
          {
            dt: "2026-06-15T12:00:00.000Z",
            d: "2026-06-15",
            ns: "3.14",
            is: "42",
            bi: "9007199254740993",
            sb: "true",
            js: '{"k":7}',
            ci: "12",
            cn: "2.5",
            cb: "99",
            cbool: "false",
            cd: "2026-06-15T12:00:00.000Z",
            cs: 123,
          },
          {
            dt: "not-date",
            d: "2026-02-30",
            ns: "nan",
            is: "1.5",
            bi: "abc",
            sb: "maybe",
            js: "{bad",
            ci: "1.5",
            cn: "",
            cb: "1.2",
            cbool: "maybe",
            cd: "bad",
            cs: {},
          },
        ],
        StrTransforms: [
          { t: "  hi  ", l: "ABC", u: "xyz", chained: "  OK  " },
          { t: "a", l: "b", u: "c", chained: "   " },
          { t: 1, l: "b", u: "c", chained: "a" },
        ],
        Wrappers: [
          { nul: null, udf: undefined, ro: [true, false], ref: 4 },
          { nul: "hi", udf: 3, ro: [], ref: 2 },
          { nul: "hi", udf: 3, ro: [], ref: 3 },
          { nul: 1, udf: "no", ro: [1], ref: 2 },
        ],
      };

      const slowIs = (node: IRNode, v: unknown) => refIsNode(node, v, 0, DEFAULT_MAX_DEPTH);
      const slowDecode = (node: IRNode, v: unknown): Result<unknown> => {
        const issues: Issue[] = [];
        const r = decodeNode(node, v, [], issues, 0, DEFAULT_MAX_DEPTH);
        return r.ok ? { ok: true, value: r.value } : { ok: false, issues };
      };
      const slowEncode = (node: IRNode, v: unknown): Result<unknown> => {
        const issues: Issue[] = [];
        const r = encodeNode(node, v, [], issues, 0, DEFAULT_MAX_DEPTH);
        return r.ok ? { ok: true, value: r.value } : { ok: false, issues };
      };

      let fastIsCount = 0;
      let fastDecodeCount = 0;
      let fastEncodeCount = 0;
      let fastStringifyCount = 0;

      for (const [name, schema] of Object.entries(schemas)) {
        const ir = schema.__ir;
        const fIs = compileFastIs(ir);
        const fDec = compileFastDecode(ir);
        const fEnc = compileFastEncode(ir);
        const fStr = compileFastStringify(ir);
        if (fIs !== null) fastIsCount++;
        if (fDec !== null) fastDecodeCount++;
        if (fEnc !== null) fastEncodeCount++;
        if (fStr !== null) fastStringifyCount++;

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

        const cases = inputsBySchema[name]!;
        const extraNoise = [null, undefined, true, 0, "", [], {}, () => {}];
        const allInputs = [...cases, extraNoise[Math.floor(rng() * extraNoise.length)]];

        for (const inp of allInputs) {
          // 1. is parity: slow === fast === refIs === AOT(bun) === AOT(v8)
          const sIs = slowIs(ir, inp);
          expect(refIs(schema, inp), `${name} refIs`).toBe(sIs);
          expect(aotBunIs(inp), `${name} bun is`).toBe(sIs);
          expect(aotV8Is(inp), `${name} v8 is`).toBe(sIs);
          if (fIs !== null) {
            expect(fIs(inp), `${name} fastIs`).toBe(sIs);
          }

          // 2. decode parity: slow === fast === refDecode === AOT(bun) === AOT(v8)
          const sDec = slowDecode(ir, inp);
          const rDec = refDecode(schema, inp);
          const bDec = aotBunDec(inp);
          const vDec = aotV8Dec(inp);
          expect(rDec, `${name} refDecode`).toEqual(sDec);
          expect(bDec, `${name} bun decode`).toEqual(sDec);
          expect(vDec, `${name} v8 decode`).toEqual(sDec);
          if (fDec !== null) {
            const fv = fDec(inp);
            if (sDec.ok) {
              expect(fv, `${name} fastDecode ok`).not.toBe(REF_FAIL);
              expect(fv, `${name} fastDecode val`).toEqual(sDec.value);
            } else {
              expect(fv, `${name} fastDecode fail`).toBe(REF_FAIL);
            }
          }

          // 3. encode & stringify parity on accepted domain values
          if (sDec.ok) {
            const domainVal = sDec.value;
            if (aotBunEnc !== undefined && aotV8Enc !== undefined) {
              const sEnc = slowEncode(ir, domainVal);
              const rEnc = refEncode(schema as EncodableSchema, domainVal as never);
              expect(rEnc, `${name} refEncode`).toEqual(sEnc);
              expect(aotBunEnc(domainVal), `${name} bun encode`).toEqual(sEnc);
              expect(aotV8Enc(domainVal), `${name} v8 encode`).toEqual(sEnc);
              if (fEnc !== null) {
                const fev = fEnc(domainVal);
                if (sEnc.ok) {
                  expect(fev, `${name} fastEncode ok`).not.toBe(REF_FAIL);
                  expect(fev, `${name} fastEncode val`).toEqual(sEnc.value);
                } else {
                  expect(fev, `${name} fastEncode fail`).toBe(REF_FAIL);
                }
              }
            }

            if (name !== "LeafBigInt" && name !== "LeafBytes") {
              const sStr = refStringifyNode(ir, domainVal, 0, DEFAULT_MAX_DEPTH);
              expect(refStringify(schema, domainVal), `${name} refStringify`).toBe(sStr);
              expect(aotBunStr(domainVal), `${name} bun stringify`).toBe(sStr);
              expect(aotV8Str(domainVal), `${name} v8 stringify`).toBe(sStr);
              if (fStr !== null) {
                expect(fStr(domainVal), `${name} fastStringify`).toBe(sStr);
              }
            }
          }
        }
      }

      // Ensure fast-plan compilers actually fired on a substantial subset (never silently bailing out on everything)
      expect(fastIsCount).toBeGreaterThanOrEqual(20);
      expect(fastDecodeCount).toBeGreaterThanOrEqual(15);
      expect(fastEncodeCount).toBeGreaterThanOrEqual(15);
      expect(fastStringifyCount).toBeGreaterThanOrEqual(15);
    } finally {
      await bunAot.cleanup();
      await v8Aot.cleanup();
    }
  });

  test("Bug #5 manual IR NaN bounds: fast-plan is matches slow interpreter across string, number, date, blob, uint8array, and array", () => {
    const manualNanSchemas: readonly IRNode[] = [
      { kind: "string", min: Number.NaN },
      { kind: "string", max: Number.NaN },
      { kind: "number", int: true, safeInt: false, finite: true, min: Number.NaN },
      { kind: "number", int: true, safeInt: false, finite: true, max: Number.NaN },
      { kind: "number", int: true, safeInt: true, finite: true, min: Number.NaN },
      { kind: "number", int: true, safeInt: true, finite: true, max: Number.NaN },
      { kind: "date", min: Number.NaN },
      { kind: "date", max: Number.NaN },
      { kind: "blob", file: false, minSize: Number.NaN },
      { kind: "blob", file: false, maxSize: Number.NaN },
      { kind: "uint8array", min: Number.NaN },
      { kind: "uint8array", max: Number.NaN },
      {
        kind: "array",
        item: { kind: "number", int: false, safeInt: false, finite: true },
        min: Number.NaN,
        unique: false,
      },
      {
        kind: "array",
        item: { kind: "number", int: false, safeInt: false, finite: true },
        max: Number.NaN,
        unique: false,
      },
    ];
    const samples: readonly unknown[] = [
      "",
      "abc",
      0,
      5,
      new Date(0),
      new Blob(["a"]),
      new Uint8Array([1, 2]),
      [],
      [1, 2],
    ];
    for (const node of manualNanSchemas) {
      const fIs = compileFastIs(node);
      for (const sample of samples) {
        const slow = refIsNode(node, sample, 0, DEFAULT_MAX_DEPTH);
        if (fIs !== null) {
          expect(fIs(sample)).toBe(slow);
        }
      }
    }
  });

  test("Bug f5120bb-12: invalid maxDepth throws RangeError uniformly across all 6 ref* entrypoints", () => {
    const S = s.object({ a: s.int() });
    const badDepths = [
      0,
      -1,
      -100,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const maxDepth of badDepths) {
      const opts = { maxDepth };
      expect(() => refIs(S, { a: 1 }, opts)).toThrow(RangeError);
      expect(() => refDecode(S, { a: 1 }, opts)).toThrow(RangeError);
      expect(() => refParse(S, { a: 1 }, opts)).toThrow(RangeError);
      expect(() => refEncode(S, { a: 1 }, opts)).toThrow(RangeError);
      expect(() => refStringify(S, { a: 1 }, opts)).toThrow(RangeError);
      expect(() => refValidateStringify(S, { a: 1 }, opts)).toThrow(RangeError);
    }
  });
});
