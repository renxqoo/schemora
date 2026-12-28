import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  analyzeSchema,
  detectReDoSRisk,
  emitSchemasModule,
  isNodeStringEscapeFree,
  isRegexEscapeFree,
  SchemaCompileError,
} from "../../src/compiler/index.ts";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { asyncSchema } from "../../src/async/index.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import {
  flattenIssues,
  fromJsonSchema,
  s,
  toJsonSchema,
  treeifyIssues,
  ValidationError,
  type AnySchema,
  type Issue,
  type Schema,
} from "../../src/index.ts";
import { refDecode, refEncode, refIs, refParse, refStringify } from "../../src/ref/index.ts";
import { deepEqual } from "../../src/runtime/equality.ts";
import { checkMultipleOf } from "../../src/runtime/index.ts";

import { compileAndLoadAot, createRng, pick } from "./property-support.ts";

// ============================================================================
// I1 + I2 + Bugs 4, 5, 6, 9, 10, 11: Ref-vs-AOT Parity (including Issues) & Non-Empty Failure Issues
// ============================================================================
describe("Invariants I1 & I2 + Codegen Regression Properties (Ref === AOT including Issues)", () => {
  test("I1/I2 + Bugs 4,5,6,9,11: AOT matches Ref on is/decode/parse/encode/stringify AND error issues", async () => {
    const defaultSym = Symbol("fallback-tag");
    const catchSym = Symbol("catch-tag");

    // Bug 4: literal "return false;" & startsWith "return false;"
    const ReturnFalseLiteralSchema = s.object({
      cmd: s.literal("return false;"),
      prefix: s.string({ startsWith: "return false;" }),
    });

    // Bug 5 (H1): union containing catch & default branches
    const UnionWithCatchDefaultSchema = s.union([
      s.object({ kind: s.literal("a"), count: s.int({ min: 1 }).default(5) }),
      s.object({ kind: s.literal("b"), tag: s.string({ min: 2 }).catch("fb") }),
      s.object({ kind: s.literal("c"), x: s.int({ min: 10 }) }),
    ]);
    const UnionCatchBranchSchema = s.union([
      s.object({ a: s.int() }),
      s.string({ min: 3 }).catch("fallback"),
    ]);
    const UnionDefaultBranchSchema = s.union([s.int({ min: 0 }).default(7), s.boolean()]);

    // Bug 6 (H2): cold path decoded value threading through codec -> refine, transform -> transform, array.unique
    const ChainedRefineAfterCodecSchema = s.object({
      when: s.codec.isoDateTime().refine((d) => d.getUTCFullYear() >= 2026, {
        id: "year2026",
        message: "year must be >= 2026",
      }),
      tag: s
        .string()
        .trim()
        .toLowerCase()
        .refine((v) => v.startsWith("ok_"), { id: "okPrefix", message: "must start with ok_" }),
      items: s.array(s.string().trim().toLowerCase(), { unique: true }),
    });

    // Bug 9 (H4): conditional encode with codec in condition
    const ConditionalCodecEncodeSchema = s.when(
      s.object(
        { kind: s.literal("timed"), at: s.codec.isoDateTime() },
        { extraKeys: "passthrough" },
      ),
      {
        then: s.object({
          kind: s.literal("timed"),
          at: s.codec.isoDateTime(),
          tz: s.string({ min: 1 }),
        }),
        else: s.object({
          kind: s.literal("plain"),
          label: s.string({ min: 1 }),
        }),
      },
    );

    // Bug 11 (H8.3): symbol, Infinity, -Infinity, NaN, -0 defaults & catches
    const SpecialDefaultsSchema = s.object({
      sym: s.symbol().default(defaultSym),
      symCatch: s.symbol().catch(catchSym),
      inf: s.number({ finite: false }).default(Number.POSITIVE_INFINITY),
      negInf: s.number({ finite: false }).default(Number.NEGATIVE_INFINITY),
      negZero: s.number().default(-0),
      nanCatch: s.number({ finite: false }).catch(Number.NaN),
    });

    // Bug H8.6: numeric-keyed object
    const NumericKeyObjectSchema = s.object({
      "0": s.string(),
      "1": s.number(),
    });

    // Bug H8.1 & H8.2: union best-branch scoring + bigint expected + inline node.message
    const UnionDeepBestBranchSchema = s.union([
      s.object({ type: s.literal("x"), nested: s.object({ leaf: s.bigint({ min: 10n }) }) }),
      s.object({
        type: s.literal("y"),
        nested: s.object({ leaf: s.string({ min: 5, message: "leaf too short" }) }),
      }),
    ]);

    // Bug H8.7: colliding lazy IDs after sanitization ("a-b" vs "a_b")
    interface NodeA {
      readonly a: number;
      readonly next: NodeA | null;
    }
    interface NodeB {
      readonly b: string;
      readonly next: NodeB | null;
    }
    const LazyA: Schema<NodeA> = s.recursive<NodeA>(
      (self) => s.object({ a: s.int(), next: self.nullable() }),
      "a-b",
    );
    const LazyB: Schema<NodeB> = s.recursive<NodeB>(
      (self) => s.object({ b: s.string(), next: self.nullable() }),
      "a_b",
    );
    const CollidingLazyIdsSchema = s.object({ left: LazyA, right: LazyB });

    const schemas: Record<string, AnySchema> = {
      ReturnFalseLiteralSchema,
      UnionWithCatchDefaultSchema,
      UnionCatchBranchSchema,
      UnionDefaultBranchSchema,
      ChainedRefineAfterCodecSchema,
      ConditionalCodecEncodeSchema,
      SpecialDefaultsSchema,
      NumericKeyObjectSchema,
      UnionDeepBestBranchSchema,
      CollidingLazyIdsSchema,
    };

    const { mod, code, cleanup } = await compileAndLoadAot(schemas);
    try {
      expect(code).not.toContain("new Function");
      expect(code).not.toMatch(/\beval\s*\(/);

      // 1. Bug 4: literal "return false;"
      const isRF = mod.isReturnFalseLiteral as (v: unknown) => boolean;
      const decRF = mod.decodeReturnFalseLiteral as (v: unknown) => {
        ok: boolean;
        value?: unknown;
        issues?: readonly Issue[];
      };
      for (const inp of [
        { cmd: "return false;", prefix: "return false; ok" },
        { cmd: "return true;", prefix: "return false; ok" },
        { cmd: "return false;", prefix: "other" },
        null,
      ]) {
        expect(isRF(inp)).toBe(refIs(ReturnFalseLiteralSchema, inp));
        expect(decRF(inp)).toEqual(refDecode(ReturnFalseLiteralSchema, inp));
      }

      // 2. Bug 5 (H1) & I2: union with catch/default NEVER returns empty issues on failure
      for (const [name, schema, inputs] of [
        [
          "UnionWithCatchDefault",
          UnionWithCatchDefaultSchema,
          [
            { kind: "a" },
            { kind: "a", count: 0 },
            { kind: "b", tag: "x" },
            { kind: "b", tag: 123 },
            { kind: "c", x: 10 },
            { kind: "c", x: 1 },
            { kind: "unknown" },
            "bad",
            null,
          ],
        ],
        ["UnionCatchBranch", UnionCatchBranchSchema, [{ a: 1 }, "hello", "x", 999, null]],
        ["UnionDefaultBranch", UnionDefaultBranchSchema, [undefined, 42, true, -1, "nope", null]],
      ] as const) {
        const aIs = mod[`is${name}`] as (v: unknown) => boolean;
        const aDec = mod[`decode${name}`] as (v: unknown) => {
          ok: boolean;
          value?: unknown;
          issues?: readonly Issue[];
        };
        for (const inp of inputs) {
          expect(aIs(inp)).toBe(refIs(schema, inp));
          const rDec = refDecode(schema, inp);
          const gotDec = aDec(inp);
          expect(gotDec.ok).toBe(rDec.ok);
          if (rDec.ok && gotDec.ok) {
            expect(gotDec.value).toEqual(rDec.value);
          } else if (!rDec.ok && !gotDec.ok) {
            expect(rDec.issues.length).toBeGreaterThan(0);
            expect(gotDec.issues?.length ?? 0).toBeGreaterThan(0);
            expect(gotDec.issues).toEqual(rDec.issues);
          }
        }
      }

      // 3. Bug 6 (H2): cold path decoded value threading (codec->refine, transform->refine, unique array)
      const decChain = mod.decodeChainedRefineAfterCodec as (v: unknown) => {
        ok: boolean;
        value?: unknown;
        issues?: readonly Issue[];
      };
      const parseChain = mod.parseChainedRefineAfterCodec as (v: unknown) => unknown;
      for (const inp of [
        { when: "2026-06-01T00:00:00.000Z", tag: "  OK_123  ", items: [" A ", "b"] },
        { when: "2025-06-01T00:00:00.000Z", tag: "  OK_123  ", items: ["a", "b"] }, // fails year2026 refine!
        { when: "2026-06-01T00:00:00.000Z", tag: "  NO_123  ", items: ["a", "b"] }, // fails okPrefix refine!
        { when: "2026-06-01T00:00:00.000Z", tag: "  OK_123  ", items: [" A ", "a"] }, // fails unique AFTER trim+lower!
        { when: "not-a-date", tag: "ok_1", items: ["a"] },
      ]) {
        const r = refDecode(ChainedRefineAfterCodecSchema, inp);
        const a = decChain(inp);
        expect(a.ok).toBe(r.ok);
        if (r.ok && a.ok) {
          expect(a.value).toEqual(r.value);
          expect(parseChain(inp)).toEqual(refParse(ChainedRefineAfterCodecSchema, inp));
        } else if (!r.ok && !a.ok) {
          expect(a.issues?.length ?? 0).toBeGreaterThan(0);
          expect(a.issues).toEqual(r.issues);
          expect(() => parseChain(inp)).toThrow(ValidationError);
        }
      }

      // 4. Bug 9 (H4): conditional encode parity on valid & invalid domain values
      const encCond = mod.encodeConditionalCodecEncode as (v: unknown) => {
        ok: boolean;
        value?: unknown;
        issues?: readonly Issue[];
      };
      for (const dom of [
        { kind: "timed", at: new Date("2026-06-01T00:00:00.000Z"), tz: "UTC" },
        { kind: "timed", at: new Date("2026-06-01T00:00:00.000Z"), tz: "" }, // triggers then-branch encode cold path!
        { kind: "plain", label: "hello" },
        { kind: "plain", label: "" }, // triggers else-branch encode cold path!
        { kind: "other", label: "x" },
      ]) {
        const r = refEncode(ConditionalCodecEncodeSchema as never, dom as never);
        const a = encCond(dom);
        expect(a.ok).toBe(r.ok);
        if (r.ok && a.ok) {
          expect(a.value).toEqual(r.value);
        } else if (!r.ok && !a.ok) {
          expect(a.issues?.length ?? 0).toBeGreaterThan(0);
          expect(a.issues).toEqual(r.issues);
        }
      }

      // 5. Bug 11 (H8.3): symbol, Infinity, -Infinity, NaN, -0 defaults & catches
      const decSpecial = mod.decodeSpecialDefaults as (v: unknown) => {
        ok: boolean;
        value?: Record<string, unknown>;
      };
      const rSp = refDecode(SpecialDefaultsSchema, { symCatch: "not-sym", nanCatch: "not-num" });
      const aSp = decSpecial({ symCatch: "not-sym", nanCatch: "not-num" });
      expect(rSp.ok && aSp.ok).toBe(true);
      if (rSp.ok && aSp.ok && aSp.value !== undefined) {
        const rv = rSp.value as Record<string, unknown>;
        expect(aSp.value.sym).toBe(defaultSym);
        expect(rv.sym).toBe(defaultSym);
        expect(aSp.value.symCatch).toBe(catchSym);
        expect(rv.symCatch).toBe(catchSym);
        expect(aSp.value.inf).toBe(Number.POSITIVE_INFINITY);
        expect(rv.inf).toBe(Number.POSITIVE_INFINITY);
        expect(aSp.value.negInf).toBe(Number.NEGATIVE_INFINITY);
        expect(rv.negInf).toBe(Number.NEGATIVE_INFINITY);
        expect(Object.is(aSp.value.negZero, -0)).toBe(true);
        expect(Object.is(rv.negZero, -0)).toBe(true);
        expect(Number.isNaN(aSp.value.nanCatch)).toBe(true);
        expect(Number.isNaN(rv.nanCatch)).toBe(true);
      }

      // 6. Bug H8.6: numeric-keyed object MUST reject arrays!
      const isNumKey = mod.isNumericKeyObject as (v: unknown) => boolean;
      const decNumKey = mod.decodeNumericKeyObject as (v: unknown) => { ok: boolean };
      expect(isNumKey(["hello", 42])).toBe(false);
      expect(decNumKey(["hello", 42]).ok).toBe(false);
      expect(isNumKey({ "0": "hello", "1": 42 })).toBe(true);
      expect(decNumKey({ "0": "hello", "1": 42 }).ok).toBe(true);

      // 7. Bug H8.1 & H8.2: union deep best-branch scoring + bigint expected + node.message
      const decBest = mod.decodeUnionDeepBestBranch as (v: unknown) => {
        ok: boolean;
        issues?: readonly Issue[];
      };
      for (const bad of [
        { type: "x", nested: { leaf: 3n } },
        { type: "y", nested: { leaf: "ab" } },
      ]) {
        const r = refDecode(UnionDeepBestBranchSchema, bad);
        const a = decBest(bad);
        expect(r.ok).toBe(false);
        expect(a.ok).toBe(false);
        if (!r.ok && !a.ok) {
          expect(a.issues).toEqual(r.issues);
        }
      }

      // 8. Bug H8.7: colliding lazy IDs ("a-b" vs "a_b") work independently without shadowing
      const isLazyCol = mod.isCollidingLazyIds as (v: unknown) => boolean;
      const decLazyCol = mod.decodeCollidingLazyIds as (v: unknown) => {
        ok: boolean;
        value?: unknown;
        issues?: readonly Issue[];
      };
      const goodLazy = {
        left: { a: 1, next: { a: 2, next: null } },
        right: { b: "ok", next: null },
      };
      const badLazy = { left: { a: 1, next: null }, right: { b: 99, next: null } };
      for (const sample of [goodLazy, badLazy]) {
        expect(isLazyCol(sample)).toBe(refIs(CollidingLazyIdsSchema, sample));
        expect(decLazyCol(sample)).toEqual(refDecode(CollidingLazyIdsSchema, sample));
      }
      expect(isLazyCol(goodLazy)).toBe(true);
      expect(isLazyCol(badLazy)).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("Bug 10 (H7): maxDepth recursion boundary is 100% identical between Ref and AOT", async () => {
    interface Chain {
      readonly v: number;
      readonly next: Chain | null;
    }
    const ChainSchema: Schema<Chain> = s.recursive<Chain>(
      (self) => s.object({ v: s.int(), next: self.nullable() }),
      "Chain",
    );

    const makeChain = (depth: number): Chain => {
      let cur: Chain = { v: depth, next: null };
      for (let i = depth - 1; i >= 1; i--) cur = { v: i, next: cur };
      return cur;
    };

    for (const maxDepth of [1, 2, 8, 12]) {
      const { mod, cleanup } = await compileAndLoadAot({ ChainSchema }, { maxDepth });
      try {
        const aIs = mod.isChain as (v: unknown) => boolean;
        const aDec = mod.decodeChain as (v: unknown) => { ok: boolean; issues?: readonly Issue[] };
        const aEnc = mod.encodeChain as (v: unknown) => { ok: boolean; issues?: readonly Issue[] };

        for (let depth = 1; depth <= maxDepth + 2; depth++) {
          const val = makeChain(depth);
          const rIs = refIs(ChainSchema, val, { maxDepth });
          const rDec = refDecode(ChainSchema, val, { maxDepth });
          const rEnc = refEncode(ChainSchema, val, { maxDepth });
          // The root is itself the first lazy edge.
          expect(rIs).toBe(depth <= maxDepth);
          expect(rDec.ok).toBe(rIs);
          expect(rEnc.ok).toBe(rIs);
          expect(aIs(val)).toBe(rIs);
          expect(aDec(val)).toEqual(rDec);
          expect(aEnc(val)).toEqual(rEnc);
        }
      } finally {
        await cleanup();
      }
    }
  });
});

// ============================================================================
// I3 + Bug 2: Escape-Free Proof Soundness Property
// ============================================================================
describe("Invariant I3 + Bug 2: Escape-Free Proof Soundness Property", () => {
  test("every regex marked escape-free accepts ZERO strings requiring JSON escaping", () => {
    // Explicit regression counterexamples discovered during formal review (C1):
    const mustBeUnsafe: readonly RegExp[] = [
      /^a|b$/, // top-level alternation unanchors both sides!
      /^[a-z]+$/m, // /m multiline allows \n inside string
      new RegExp("^[a-z]+$", "v"), // /v flag unsupported by ASCII class parser
      /^abc\$/, // escaped literal $ is NOT end anchor!
      /^\0$/, // NUL control byte
      /^\f$/, // form feed
      /^\n$/, // newline
      /^\r$/, // carriage return
      /^\t$/, // tab
      /^\v$/, // vertical tab
      /^\cJ$/, // control-J (\n)
      /^\x22$/, // quote hex escape
      /^\u0022$/, // quote unicode escape
      /^\u{22}$/u, // quote unicode brace escape
      new RegExp("^\\42$"), // octal/backref escape
      /^\p{P}+$/u, // unicode punctuation includes " and \
      /^\s+$/, // whitespace includes \n, \t, \r
      /^(?:a|b"c)$/, // literal quote inside group
      /^(?:a|b\\c)$/, // literal backslash inside group
      /^[ -~]+$/, // ASCII printable range includes " (0x22) and \ (0x5C)
      /^[a-z]+\b$/, // \b
      new RegExp("^a\\1$"), // backreference
    ];

    for (const re of mustBeUnsafe) {
      expect({ source: re.source, flags: re.flags, safe: isRegexEscapeFree(re) }).toEqual({
        source: re.source,
        flags: re.flags,
        safe: false,
      });
    }

    // Static string defaultValue containing " or \ MUST disqualify escape-free proof!
    expect(isNodeStringEscapeFree(s.uuid().default('a"b').__ir)).toBe(false);
    expect(isNodeStringEscapeFree(s.uuid().default("a\\b").__ir)).toBe(false);
    expect(isNodeStringEscapeFree(s.uuid().default("a\nb").__ir)).toBe(false);
    expect(
      isNodeStringEscapeFree(s.uuid().default("550e8400-e29b-41d4-a716-446655440000").__ir),
    ).toBe(true);

    // Property test over 120 generated regexes & adversarial strings requiring JSON escaping!
    const rng = createRng(0x33333333);
    const unsafeChars = [
      '"',
      "\\",
      "\n",
      "\r",
      "\t",
      "\b",
      "\f",
      "\u0000",
      "\u001f",
      "\ud800",
      "\udfff",
    ];
    const adversarialStrings = [
      ...unsafeChars,
      ...unsafeChars.map((c) => `abc${c}def`),
      ...unsafeChars.map((c) => `a${c}`),
      ...unsafeChars.map((c) => `${c}b`),
      "a\nb",
      'foo"bar',
      "foo\\bar",
      "abc$",
      "abc$xyz",
    ];
    const atoms = [
      "[a-z]",
      "[0-9]",
      "[A-Z_-]",
      "[a-z0-9./:+]",
      "[!-~]",
      "[^a]",
      ".",
      "\\d",
      "\\w",
      "\\s",
      "\\n",
      "\\x22",
      "\\0",
      "\\-",
      "\\.",
      "\\+",
      "a",
      '"',
      "\\\\",
      "(?:foo|bar)",
      '(?:a|b"c)',
    ];
    const quants = ["", "+", "*", "?", "{1,4}", "{2}"];
    const flagSets = ["", "i", "u", "m"];

    let provenSafeCount = 0;
    for (let i = 0; i < 120; i++) {
      const anchoredStart = rng() < 0.85 ? "^" : "";
      const anchoredEnd = rng() < 0.85 ? (rng() < 0.1 ? "\\$" : "$") : "";
      const partCount = 1 + Math.floor(rng() * 3);
      const parts: string[] = [];
      for (let p = 0; p < partCount; p++) {
        parts.push(pick(rng, atoms) + pick(rng, quants));
      }
      const sep = rng() < 0.15 ? "|" : "";
      const src = `${anchoredStart}${parts.join(sep)}${anchoredEnd}`;
      const flags = pick(rng, flagSets);
      let re: RegExp;
      try {
        re = new RegExp(src, flags);
      } catch {
        continue;
      }
      if (isRegexEscapeFree(re)) {
        provenSafeCount++;
        for (const str of adversarialStrings) {
          if (re.test(str)) {
            // Soundness theorem: EVERY accepted string MUST need zero JSON escaping!
            expect(JSON.stringify(str)).toBe(`"${str}"`);
          }
        }
      }
    }
    expect(provenSafeCount).toBeGreaterThan(15);
  });
});

// ============================================================================
// I4 + Bug 14 + Bug 15: Optionality/Fluent Modifiers & TemplateLiteral Properties
// ============================================================================
describe("Invariant I4 + Bugs 14 & 15: Fluent Optionality & TemplateLiteral", () => {
  test("Bug 14: .optional()/.default() chained before .trim()/.refine()/.transform()/.readonly() & .partial() on default", () => {
    const Obj = s.object({
      note: s.string().optional().trim(),
      label: s.string().optional().toLowerCase().readonly(),
      score: s
        .int({ min: 0 })
        .default(10)
        .refine((n) => n % 2 === 0, { id: "even" }),
      tag: s
        .string()
        .optional()
        .transform(s.string(), (v) => v.toUpperCase()),
    });

    // Missing all 4 fields MUST succeed (all optional or defaulted!)
    const rEmpty = Obj.decode({});
    expect(rEmpty.ok).toBe(true);
    if (rEmpty.ok) {
      expect(rEmpty.value).toEqual({ score: 10 });
      expect("note" in rEmpty.value).toBe(false);
    }

    // Provided fields still apply chained trim/lower/refine/transform!
    const rFull = Obj.decode({ note: "  hi  ", label: "ABC", score: 4, tag: "dev" });
    expect(rFull.ok).toBe(true);
    if (rFull.ok) {
      expect(rFull.value).toEqual({ note: "hi", label: "abc", score: 4, tag: "DEV" });
    }

    // Chained refine rejects odd score
    expect(Obj.decode({ score: 3 }).ok).toBe(false);

    // .partial() on object with .default() unwraps default so omitted field stays omitted!
    const WithDef = s.object({ count: s.int().default(42), name: s.string() }).strict();
    const Patch = WithDef.partial();
    const rPatch = Patch.decode({});
    expect(rPatch.ok).toBe(true);
    if (rPatch.ok) {
      expect(rPatch.value).toEqual({});
      expect("count" in rPatch.value).toBe(false);
    }

    // .merge() preserves explicit extraKeys
    const MergedStrict = s
      .object({ a: s.int() })
      .strict()
      .merge(s.object({ b: s.string() }));
    expect(MergedStrict.__ir.kind === "object" ? MergedStrict.__ir.extraKeys : undefined).toBe(
      "reject",
    );
    expect(MergedStrict.decode({ a: 1, b: "x", extra: 1 }).ok).toBe(false);
  });

  test("Bug 15: s.templateLiteral handles /i formats (ulid), escaped \\$, and repeated mac() without backreference bug", () => {
    const PairMac = s.templateLiteral([s.mac(), "_", s.mac()]);
    const mac = ["00", "1a", "2B", "3c", "4D", "5e"];
    const UlidKey = s.templateLiteral(["evt_", s.ulid()]);
    const PriceTag = s.templateLiteral([s.string({ pattern: /^\d+\$$/ }), "_usd"]);
    for (const left of [":", "-"])
      for (const right of [":", "-"]) {
        const suffix = "_" + mac.join(right);
        expect(PairMac.is(mac.join(left) + suffix)).toBe(true);
        expect(
          PairMac.is(mac[0] + (left === ":" ? "-" : ":") + mac.slice(1).join(left) + suffix),
        ).toBe(false);
      }
    const rng = createRng(15);
    for (let i = 0; i < 32; i++) {
      const ulid = Array.from("01ARZ3NDEKTSV4RRFFQ69G5FAV", (c) =>
        rng() < 0.5 ? c : c.toLowerCase(),
      ).join("");
      expect(UlidKey.is("evt_" + ulid)).toBe(true);
      expect(UlidKey.is("EVT_" + ulid)).toBe(false);
      expect(UlidKey.is("evt_" + ulid.slice(1))).toBe(false);
      const price = String(Math.floor(rng() * 1e8));
      expect(PriceTag.is(price + "$_usd")).toBe(true);
      expect(PriceTag.is(price + "_usd")).toBe(false);
    }
  });
});

// ============================================================================
// I5 + Bug 13: Codec Bidirectional Round-Trip & Stringify Consistency
// ============================================================================
describe("Invariant I5 + Bug 13: Codec Round-Trip & Stringify Consistency", () => {
  test("numberString, intString, isoDate, isoDateTime, bigintString, jsonString & intersection codecs satisfy round-trip laws", async () => {
    const rng = createRng(0x55555555);
    const numCodec = s.codec.numberString();
    const intCodec = s.codec.intString();
    const dateCodec = s.codec.isoDate();
    const dtCodec = s.codec.isoDateTime();

    // 1. Scientific notation & boundary numbers in numberString (previously rejected "1e-7"!)
    for (const n of [0, -0, 1, -42, 1e-7, -3.5e-12, 1e21, 1.25e15, 0.3, Number.MAX_SAFE_INTEGER]) {
      const enc = numCodec.encode(n);
      expect(enc.ok).toBe(true);
      if (enc.ok) {
        const dec = numCodec.decode(enc.value);
        expect(dec.ok).toBe(true);
        if (dec.ok) expect(dec.value).toBe(n === 0 ? 0 : n);
      }
    }
    for (let i = 0; i < 100; i++) {
      const n = (rng() - 0.5) * Math.pow(10, Math.floor(rng() * 30) - 15);
      if (!Number.isFinite(n)) continue;
      const enc = numCodec.encode(n);
      expect(enc.ok).toBe(true);
      if (enc.ok) {
        const dec = numCodec.decode(enc.value);
        expect(dec.ok).toBe(true);
        if (dec.ok) expect(dec.value).toBe(n);
      }
    }

    // 2. intString rejects scientific notation floats & encodes safe ints cleanly
    expect(intCodec.encode(1e21).ok).toBe(false); // > MAX_SAFE_INTEGER
    for (const k of [0, 1, -1, 42, -999999, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
      const enc = intCodec.encode(k);
      expect(enc.ok).toBe(true);
      if (enc.ok) {
        const dec = intCodec.decode(enc.value);
        expect(dec.ok).toBe(true);
        if (dec.ok) expect(dec.value).toBe(k);
      }
    }

    // 3. isoDate & isoDateTime year bounds (0000-9999): reject negative & 5-digit years!
    for (const badYear of [-1, -100, 10000, 123456]) {
      const d = new Date(0);
      d.setUTCFullYear(badYear);
      expect(dateCodec.encode(d).ok).toBe(false);
      expect(dtCodec.encode(d).ok).toBe(false);
    }
    for (const goodIso of ["0001-01-01", "1999-12-31", "2024-02-29", "9999-12-31"]) {
      const dec = dateCodec.decode(goodIso);
      expect(dec.ok).toBe(true);
      if (dec.ok) {
        const enc = dateCodec.encode(dec.value);
        expect(enc).toEqual({ ok: true, value: goodIso });
      }
    }

    // 4. Intersection with codecs & jsonString containing BigInt: stringify matches Ref === AOT === JSON.parse === encode!
    const IntersectCodecSchema = s.intersection(
      s.object({ id: s.codec.bigintString() }),
      s.object({
        at: s.codec.isoDateTime(),
        nested: s.codec.jsonString(s.object({ big: s.codec.bigintString(), ok: s.boolean() })),
      }),
    );

    const { mod, cleanup } = await compileAndLoadAot({ IntersectCodecSchema });
    try {
      const wire = {
        id: "9007199254740993123",
        at: "2026-06-15T12:00:00.000Z",
        nested: '{"big":"42","ok":true}',
      };
      const rDec = refDecode(IntersectCodecSchema, wire);
      const aDec = (mod.decodeIntersectCodec as (v: unknown) => { ok: boolean; value?: unknown })(
        wire,
      );
      expect(rDec.ok && aDec.ok).toBe(true);
      if (rDec.ok && aDec.ok) {
        const refStr = refStringify(IntersectCodecSchema, rDec.value);
        const aotStr = (mod.stringifyIntersectCodec as (v: unknown) => string)(aDec.value);
        expect(aotStr).toBe(refStr);
        expect(JSON.parse(aotStr)).toEqual(wire);
      }
    } finally {
      await cleanup();
    }
  });
});

// ============================================================================
// I6 + Bug 16: Termination Analysis & ReDoS Detector Soundness
// ============================================================================
describe("Invariant I6 + Bug 16: Termination Analysis & ReDoS Soundness", () => {
  test("rejects unguarded recursion across optional, conditional.condition & xor; accepts guarded recursion", () => {
    const InfOptional: Schema<unknown> = s.recursive(
      (self) => self.optional() as unknown as Schema<unknown>,
      "InfOpt",
    );
    const InfCondCondition: Schema<unknown> = s.recursive(
      (self) => s.when(self, { then: s.string(), else: s.number() }),
      "InfCond",
    );
    const InfXor: Schema<unknown> = s.recursive(
      (self) => s.xor([s.object({ a: self }), s.object({ b: self })]),
      "InfXor",
    );

    for (const bad of [InfOptional, InfCondCondition, InfXor]) {
      expect(() => analyzeSchema(bad)).toThrow(SchemaCompileError);
    }

    // Also verify unguarded zero-step xor cycle (`xor([self, s.string()])`) IS rejected!
    const InfXorImmediate: Schema<unknown> = s.recursive(
      (self) => s.xor([self, s.string()]),
      "InfXorImmediate",
    );
    expect(() => analyzeSchema(InfXorImmediate)).toThrow(SchemaCompileError);

    // Terminating guarded xor with a base-case branch MUST pass!
    const SafeXor: Schema<unknown> = s.recursive(
      (self) => s.xor([s.object({ leaf: s.string() }), s.object({ child: self })]),
      "SafeXor",
    );
    expect(() => analyzeSchema(SafeXor)).not.toThrow();
    for (const min of [0, 1, 2, 4]) {
      const nested = s.recursive<unknown>((self) => s.array(self, { min }), "nested");
      const analyze = () => analyzeSchema(nested);
      if (min === 0) expect(analyze).not.toThrow();
      else expect(analyze).toThrow(SchemaCompileError);
    }
  });

  test("ReDoS heuristic avoids false positives on fixed {n} quantifiers (base64/uuid) and flags true catastrophic patterns", () => {
    // Must NOT false-positive (previously `^(?:[A-Za-z0-9+/]{4})*$` false-positived!):
    const safeRegexes = [
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/,
      /^[a-z0-9_-]{2,32}$/,
    ];
    for (const re of safeRegexes) {
      expect(detectReDoSRisk(re)).toBeNull();
    }
    // Built-in s.base64() produces 0 warnings in auditSchema!
    expect(auditSchema(s.object({ tok: s.base64() })).warnings).toEqual([]);

    // Must flag true ReDoS patterns:
    const riskyRegexes = [/(a+)+$/, /([a-z]+)*$/, /(a|a)+$/, /.*.*a$/];
    for (const re of riskyRegexes) {
      expect(detectReDoSRisk(re)).not.toBeNull();
    }
  });
});

// ============================================================================
// I7 + Bug 17: auditSchema & diffSchemas Compatibility Soundness Property
// ============================================================================
describe("Invariant I7 + Bug 17: auditSchema & diffSchemas Soundness", () => {
  test("auditSchema catches raw Date/BigInt inside non-codec fields, respects codec wire types, and unwraps wrapped descriptions", () => {
    // Nested codec inside object: wire is JSON-safe string, domain is Date -> 0 llm_unsupported_type warnings!
    const CodecWithDesc = s
      .object({
        at: s.codec
          .isoDateTime()
          .describe("ISO timestamp")
          .default(() => new Date(0)),
      })
      .strict()
      .describe("Root");
    const report = auditSchema(CodecWithDesc, { llm: true, requireExplicitExtraKeys: true });
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([]);

    // Non-codec Date / BigInt MUST still be flagged under llm: true!
    const RawDate = s.object({ at: s.date().describe("raw date") }).describe("Root");
    expect(
      auditSchema(RawDate, { llm: true }).warnings.some((w) => w.code === "llm_unsupported_type"),
    ).toBe(true);
  });

  test("diffSchemas preserves sampled witnesses for compatible changes (250 pairs and 7 regressions)", () => {
    // 1. Explicit regression tests for all 7 historical diffSchemas counterexamples!
    expect(diffSchemas(s.number({ finite: false }), s.number({ finite: true })).compatible).toBe(
      false,
    );
    expect(diffSchemas(s.number({ min: 0 }), s.number({ exclusiveMin: 0 })).compatible).toBe(false);
    expect(diffSchemas(s.number({ max: 10 }), s.number({ exclusiveMax: 10 })).compatible).toBe(
      false,
    );
    expect(
      diffSchemas(
        s.codec({
          name: "A",
          wire: s.string(),
          domain: s.number({ min: 0 }),
          decode: Number,
          encode: String,
        }),
        s.codec({
          name: "A",
          wire: s.string(),
          domain: s.number({ min: 10 }),
          decode: Number,
          encode: String,
        }),
      ).compatible,
    ).toBe(false);
    expect(diffSchemas(s.instanceOf(Uint8Array), s.instanceOf(Int8Array)).compatible).toBe(false);
    expect(
      diffSchemas(
        s.custom("a", (v): v is string => typeof v === "string"),
        s.custom("b", (v): v is number => typeof v === "number"),
      ).compatible,
    ).toBe(false);
    expect(
      diffSchemas(s.union([s.string(), s.number()]), s.union([s.number(), s.string()])).compatible,
    ).toBe(true); // reordered union branches are compatible!
    expect(
      diffSchemas(
        s.when({ k: s.literal("a") }, { then: { k: s.literal("a"), x: s.int() } }),
        s.when({ k: s.literal("b") }, { then: { k: s.literal("b"), x: s.int() } }),
      ).compatible,
    ).toBe(false);
    expect(
      diffSchemas(
        s.string().refine((v) => v.length > 1),
        s.string().refine((v) => v.length > 5),
      ).compatible,
    ).toBe(false); // different refine closures!

    // 2. Seeded checks over 250 random schema pairs (A, B) x 60 probe values!
    const rng = createRng(0x77777777);
    const numSchemas = [
      s.number({ finite: false }),
      s.number(),
      s.number({ min: 0 }),
      s.number({ exclusiveMin: 0 }),
      s.number({ min: 0, max: 10 }),
      s.number({ min: 0, exclusiveMax: 10 }),
      s.number({ min: 1, max: 5 }),
      s.int({ min: 0, max: 10 }),
    ];
    const strSchemas = [
      s.string(),
      s.string({ min: 1 }),
      s.string({ min: 1, max: 5 }),
      s.string({ max: 10 }),
      s.enum(["a", "b"]),
      s.enum(["a", "b", "c"]),
      s.literal("a"),
    ];
    const extraModes = ["strip", "reject", "passthrough"] as const;

    const genSchemaOfKind = (kind: number): AnySchema => {
      if (kind === 0) return pick(rng, numSchemas);
      if (kind === 1) return pick(rng, strSchemas);
      if (kind === 2) {
        const aOpt = rng() < 0.5;
        const hasB = rng() < 0.6;
        const bOpt = rng() < 0.5;
        const aSchema = pick(rng, numSchemas);
        const shape: Record<string, AnySchema> = { a: aOpt ? aSchema.optional() : aSchema };
        if (hasB) {
          const bSchema = pick(rng, strSchemas);
          shape.b = bOpt ? bSchema.optional() : bSchema;
        }
        return s.object(shape, { extraKeys: pick(rng, extraModes) });
      }
      if (kind === 3) {
        return s.union([pick(rng, numSchemas), pick(rng, strSchemas)]);
      }
      return s.array(pick(rng, numSchemas), {
        ...(rng() < 0.5 ? { min: Math.floor(rng() * 3) } : {}),
        ...(rng() < 0.5 ? { max: 2 + Math.floor(rng() * 3) } : {}),
      });
    };

    const probeValues: unknown[] = [
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -5,
      0,
      0.5,
      1,
      5,
      9.5,
      10,
      11,
      "",
      "a",
      "b",
      "c",
      "abcdef",
      "abcdefghijk",
      {},
      { a: 0 },
      { a: 1, b: "a" },
      { a: 5, b: "c", extra: 1 },
      { a: 10, b: "abcdef" },
      { b: "a" },
      [],
      [0],
      [1, 5],
      [1, 2, 3, 4],
      [Number.POSITIVE_INFINITY],
      null,
      true,
    ];

    let compatiblePairsChecked = 0;
    for (let i = 0; i < 300; i++) {
      // Pair mostly same-kind schemas (80%) so we exercise rich compatible widenings across all 5 IR families!
      const kindA = Math.floor(rng() * 5);
      const kindB = rng() < 0.8 ? kindA : Math.floor(rng() * 5);
      const A = genSchemaOfKind(kindA);
      const B = genSchemaOfKind(kindB);
      const diff = diffSchemas(A, B);
      if (diff.compatible) {
        compatiblePairsChecked++;
        for (const x of probeValues) {
          if (refDecode(A, x).ok) {
            if (!refDecode(B, x).ok) {
              throw new Error(
                `diffSchemas soundness counterexample! compatible=true but A accepts ${JSON.stringify(x)} while B rejects it. diff=${diff.summary}`,
              );
            }
          }
        }
      }
    }
    expect(compatiblePairsChecked).toBeGreaterThan(50);
  });
});

// ============================================================================
// I9 + Bug 3: Prototype-Pollution & Untrusted-Key Safety
// ============================================================================
describe("Invariant I9 + Bug 3: Prototype-Pollution & Untrusted-Key Safety", () => {
  test("AOT rejects inherited prototype properties, never pollutes Object.prototype, and error/JSON-Schema utils survive prototype keys", async () => {
    const ProtoSchema = s.object({
      a: s.string(),
      opt: s.int().optional(),
    });
    const { mod, cleanup } = await compileAndLoadAot({ ProtoSchema });
    try {
      const aIs = mod.isProto as (v: unknown) => boolean;
      const aDec = mod.decodeProto as (v: unknown) => { ok: boolean; issues?: readonly Issue[] };

      // Object inheriting `a` from prototype MUST be rejected by BOTH Ref and AOT!
      const inheritedReq: unknown = Object.create({ a: "from-proto" });
      expect(refIs(ProtoSchema, inheritedReq)).toBe(false);
      expect(aIs(inheritedReq)).toBe(false);
      expect(refDecode(ProtoSchema, inheritedReq).ok).toBe(false);
      expect(aDec(inheritedReq).ok).toBe(false);

      // Object inheriting optional `opt` from prototype must NOT pick up inherited value!
      const inheritedOpt: unknown = Object.assign(
        Object.create({ opt: "bad-string-from-proto" }) as Record<string, unknown>,
        { a: "own" },
      );
      expect(refIs(ProtoSchema, inheritedOpt)).toBe(true);
      expect(aIs(inheritedOpt)).toBe(true);
      const decOpt = aDec(inheritedOpt);
      expect(decOpt.ok).toBe(true);
    } finally {
      await cleanup();
    }

    // Bug C2: flattenIssues & treeifyIssues MUST NOT crash or pollute on __proto__/toString/constructor!
    const hostileIssues: Issue[] = [
      { path: ["__proto__"], code: "invalid_type", expected: "string" },
      { path: ["toString"], code: "invalid_type", expected: "string" },
      { path: ["constructor", "valueOf"], code: "too_small", expected: ">= 1" },
      { path: ["hasOwnProperty", "prototype"], code: "custom", message: "bad" },
    ];
    const flat = flattenIssues(hostileIssues);
    expect(Object.hasOwn(flat.fieldErrors, "__proto__")).toBe(true);
    expect(Object.hasOwn(flat.fieldErrors, "toString")).toBe(true);
    expect(Object.hasOwn(flat.fieldErrors, "constructor.valueOf")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const tree = treeifyIssues(hostileIssues);
    expect(tree.properties !== undefined && Object.hasOwn(tree.properties, "__proto__")).toBe(true);
    expect(tree.properties !== undefined && Object.hasOwn(tree.properties, "toString")).toBe(true);
    const ctorNode =
      tree.properties !== undefined
        ? (Object.getOwnPropertyDescriptor(tree.properties, "constructor")?.value as
            { properties?: Record<string, unknown> } | undefined)
        : undefined;
    expect(
      ctorNode?.properties !== undefined && Object.hasOwn(ctorNode.properties, "valueOf"),
    ).toBe(true);

    // Bug M8: toJsonSchema on object with "__proto__" property MUST create own property, not mutate prototype!
    const jsProto = toJsonSchema(s.object({ ["__proto__"]: s.string(), normal: s.int() }));
    const props = jsProto.properties as Record<string, unknown>;
    expect(Object.hasOwn(props, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
  });
});

// ============================================================================
// I10 + Bug 19: JSON Schema Round-Trip Edge Cases
// ============================================================================
describe("Invariant I10 + Bug 19: JSON Schema Round-Trip Soundness", () => {
  test("preserves deprecated, $id, uri format, RFC 6901 special $defs names, record propertyNames & llm-strict empty objects", () => {
    // 1. Metadata + uri format + record propertyNames + bigint bounds
    const Orig = s
      .object({
        link: s.url(),
        labels: s.record(s.string({ pattern: /^[a-z]+$/ }), s.int({ min: 0 })),
      })
      .meta({ id: "https://example.com/orig", deprecated: true, title: "Orig" });

    const js = toJsonSchema(Orig);
    expect(js.$id).toBe("https://example.com/orig");
    expect(js.deprecated).toBe(true);
    expect(
      (js.properties as Record<string, Record<string, unknown>>).labels?.propertyNames,
    ).toEqual({ type: "string", pattern: "^[a-z]+$" });

    const rt = fromJsonSchema(js, { validateFormats: true });
    expect(rt.__ir.meta?.deprecated).toBe(true);
    expect(rt.__ir.meta?.id).toBe("https://example.com/orig");
    expect(refIs(rt, { link: "https://example.com/a", labels: { ok: 1 } })).toBe(true);
    expect(refIs(rt, { link: "not-a-url", labels: { ok: 1 } })).toBe(false);
    expect(refIs(rt, { link: "https://example.com/a", labels: { BAD: 1 } })).toBe(false);

    // 2. RFC 6901 $defs escaping ("a/b", "a~b", "toString")
    for (const defName of ["a/b", "a~b", "toString"]) {
      interface Rec {
        readonly v: number;
        readonly next: Rec | null;
      }
      const RecSchema: Schema<Rec> = s.recursive<Rec>(
        (self) => s.object({ v: s.int(), next: self.nullable() }),
        defName,
      );
      const recJs = toJsonSchema(RecSchema);
      const recRt = fromJsonSchema(recJs);
      expect(refIs(recRt, { v: 1, next: { v: 2, next: null } })).toBe(true);
      expect(refIs(recRt, { v: 1, next: { v: "bad", next: null } })).toBe(false);
    }

    // 3. RFC 6901 percent-encoded slash `%2F` inside JSON Pointer fragment
    const pctSchema = fromJsonSchema({
      $defs: { "x/y": { type: "string", minLength: 2 } },
      $ref: "#/$defs/x~1y",
    });
    expect(refIs(pctSchema, "ok")).toBe(true);
    expect(refIs(pctSchema, "a")).toBe(false);

    // 4. Empty object under llm-strict includes required: []
    const emptyLlm = toJsonSchema(s.object({}), { target: "llm-strict" });
    expect(emptyLlm.additionalProperties).toBe(false);
    expect(emptyLlm.required).toEqual([]);

    // 5. BigInt min/max preserved in JSON Schema
    const bigJs = toJsonSchema(s.bigint({ min: 0n, max: 100n }));
    expect(bigJs.minimum).toBe(0);
    expect(bigJs.maximum).toBe(100);
  });
});

// ============================================================================
// I11: Zero-Eval / CSP & Browser-Safe Root + Real Tree-Shaking Bundle Audit
// ============================================================================
describe("Invariant I11: Zero-Eval, Browser-Safe Root & Real Tree-Shaking Proof", () => {
  const scanner = new Bun.Transpiler({ loader: "js" });
  const nodeImports = (source: string) =>
    scanner
      .scanImports(source)
      .filter((i) => i.path.startsWith("node:"))
      .map((i) => i.path);
  test("import checks distinguish Node dependencies from object keys and user strings", () => {
    for (const spec of ["node:fs", "node:path", "node:url"]) {
      expect(nodeImports(`export const value={node: "${spec}"}`)).toEqual([]);
      for (const code of [
        `import "${spec}"`,
        `import("${spec}")`,
        `require("${spec}")`,
        `export * from "${spec}"`,
      ]) {
        expect(nodeImports(code)).toEqual([spec]);
      }
    }
  });
  test("all 10 browser-safe dist entrypoints are transitively zero-eval, node-free, and dist .d.ts has zero .ts specifiers", async () => {
    const distDir = path.resolve("dist");
    const browserSafeEntries = [
      "index.js",
      "schema/index.js",
      "runtime/index.js",
      "errors/index.js",
      "async/index.js",
      "standard/index.js",
      "json-schema/index.js",
      "ref/index.js",
      "audit/index.js",
      "compiler/index.js",
    ];
    const interpreterFree = new Set([
      "schema/index.js",
      "runtime/index.js",
      "errors/index.js",
      "async/index.js",
      "audit/index.js",
      "compiler/index.js",
    ]);
    const validatorFree = new Set(["schema/index.js", "audit/index.js"]);

    for (const entry of browserSafeEntries) {
      const pending = new Set([path.join(distDir, entry)]);
      for (const file of pending) {
        const content = await fsp.readFile(file, "utf8");
        expect(content).not.toMatch(/\beval\s*\(/);
        expect(content).not.toContain("new Function");
        expect(nodeImports(content)).toEqual([]);
        if (interpreterFree.has(entry)) {
          expect(content).not.toMatch(/\b(?:refDecode|refIs|refIsNode)\b/);
        }
        if (validatorFree.has(entry)) {
          expect(content).not.toMatch(
            /\b(?:validateIsoDateTime|validateIpv6|checkMultipleOf|matchTemplate|matchesMime|validateHttpUrl)\b/,
          );
        }
        for (const { path: spec } of scanner.scanImports(content)) {
          if (spec.startsWith(".")) pending.add(path.resolve(path.dirname(file), spec));
        }
      }
    }

    // Bug 7a9d0e6-2 / II-15: every emitted dist/**/*.d.ts uses .js/.mjs/.cjs specifiers (never .ts)
    const walkDts = async (dir: string): Promise<string[]> => {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) files.push(...(await walkDts(full)));
        else if (e.isFile() && e.name.endsWith(".d.ts")) files.push(full);
      }
      return files;
    };
    const dtsFiles = await walkDts(distDir);
    expect(dtsFiles.length).toBeGreaterThan(20);
    const residualTsRe = /(?:from\s+|import\s*\()\s*["']\.\.?\/[^"']*?\.[cm]?ts["']/;
    for (const file of dtsFiles) {
      const content = await fsp.readFile(file, "utf8");
      expect(residualTsRe.test(content)).toBe(false);
    }
  });

  test("I51: src/ forms a 0-cycle file graph and strict 0-cycle layered DAG", async () => {
    const srcDir = path.resolve("src");
    const tsScanner = new Bun.Transpiler({ loader: "ts" });
    const walkTs = async (dir: string): Promise<string[]> => {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) files.push(...(await walkTs(full)));
        else if (e.isFile() && e.name.endsWith(".ts")) files.push(full);
      }
      return files;
    };
    const srcFiles = await walkTs(srcDir);
    const adj = new Map<string, string[]>();
    for (const file of srcFiles) {
      const rel = path.relative(srcDir, file).replaceAll("\\", "/");
      const raw = (await fsp.readFile(file, "utf8")).replace(/^#![^\r\n]*\r?\n/, "");
      const deps: string[] = [];
      for (const imp of tsScanner.scanImports(raw)) {
        if (imp.path.startsWith(".")) {
          deps.push(
            path.relative(srcDir, path.resolve(path.dirname(file), imp.path)).replaceAll("\\", "/"),
          );
        }
      }
      adj.set(rel, deps);
    }

    const findCycles = (graph: ReadonlyMap<string, readonly string[]>): string[][] => {
      const state = new Map<string, number>();
      const stack: string[] = [];
      const cycles: string[][] = [];
      const dfs = (u: string) => {
        state.set(u, 1);
        stack.push(u);
        for (const v of graph.get(u) ?? []) {
          if (state.get(v) === 1) cycles.push([...stack.slice(stack.indexOf(v)), v]);
          else if (!state.has(v)) dfs(v);
        }
        stack.pop();
        state.set(u, 2);
      };
      for (const node of graph.keys()) if (!state.has(node)) dfs(node);
      return cycles;
    };
    expect(findCycles(adj)).toEqual([]);

    const layerOf = (rel: string): string => {
      if (rel.startsWith("compiler/mid/")) return "compiler/mid";
      if (rel.startsWith("compiler/codegen/")) return "compiler/codegen";
      const slash = rel.indexOf("/");
      return slash === -1 ? rel : rel.slice(0, slash);
    };
    const layerGraph = new Map<string, Set<string>>();
    for (const [u, vs] of adj) {
      const lu = layerOf(u);
      const set = layerGraph.get(lu) ?? new Set<string>();
      for (const v of vs) {
        const lv = layerOf(v);
        if (lu !== lv) set.add(lv);
      }
      layerGraph.set(lu, set);
    }
    const layerAdj = new Map([...layerGraph].map(([k, v]) => [k, [...v]]));
    expect(findCycles(layerAdj)).toEqual([]);
  });

  test("browser bundle of in-file s.compile(...) WITH .trim() + s.codec.isoDateTime() + .refine() is browser-safe & tree-shakes optional subsystems", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-treeshake-"));
    try {
      const corePath = path.resolve("src/index.ts");
      const runtimePath = path.resolve("src/runtime/index.ts");

      // 1. Pure IR in-file s.compile(...) eliminates ALL IR builders + ref interpreter (< 6 KB!)
      const pureEntry = path.join(tmpDir, "pure.ts");
      const pureOut = path.join(tmpDir, "pure-dist");
      await fsp.writeFile(
        pureEntry,
        `import { s } from ${JSON.stringify(corePath)};
export const Pure = s.compile(s.object({ id: s.uuid(), count: s.int({ min: 0 }) }).strict());
`,
        "utf8",
      );
      const pureBuilt = await Bun.build({
        entrypoints: [pureEntry],
        outdir: pureOut,
        target: "browser",
        minify: true,
        plugins: [
          schemoraBunPlugin({
            coreImport: corePath,
            runtimeImport: runtimePath,
            transformInFile: true,
          }),
        ],
      });
      expect(pureBuilt.success).toBe(true);
      const pureBundle = await fsp.readFile(path.join(pureOut, "pure.js"), "utf8");
      expect(pureBundle).not.toContain("new Function");
      expect(pureBundle).not.toMatch(/\beval\s*\(/);
      expect(nodeImports(pureBundle)).toEqual([]);
      expect(pureBundle).not.toContain("refDecode");
      expect(pureBundle.length).toBeLessThan(6_000);

      // 2. Closure/codec in-file s.compile(...) stays 100% browser-safe & tree-shakes compiler/audit/json-schema/async!
      const entry = path.join(tmpDir, "app.ts");
      const outDir = path.join(tmpDir, "dist");
      await fsp.writeFile(
        entry,
        `import { s } from ${JSON.stringify(corePath)};
export const Event = s.compile(
  s.object({
    title: s.string({ min: 1 }).trim(),
    at: s.codec.isoDateTime(),
    count: s.int({ min: 1 }).refine((n) => n % 2 === 0, { id: "even" }),
  }).strict(),
);
`,
        "utf8",
      );
      const built = await Bun.build({
        entrypoints: [entry],
        outdir: outDir,
        target: "browser",
        minify: true,
        plugins: [
          schemoraBunPlugin({
            coreImport: corePath,
            runtimeImport: runtimePath,
            transformInFile: true,
          }),
        ],
      });
      expect(built.success).toBe(true);
      const bundle = await fsp.readFile(path.join(outDir, "app.js"), "utf8");
      expect(bundle).not.toContain("new Function");
      expect(bundle).not.toMatch(/\beval\s*\(/);
      expect(nodeImports(bundle)).toEqual([]);
      // Compiler, audit, json-schema, and async MUST be 100% tree-shaken away!
      expect(bundle).not.toContain("auditSchema");
      expect(bundle).not.toContain("toJsonSchema");
      expect(bundle).not.toContain("fromJsonSchema");
      expect(bundle).not.toContain("analyzeSchema");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// I12 + Bugs 7, 8, 20: No Uncaught Crash on Throwing Predicates / Invalid Encode / async refinement
// ============================================================================
describe("Invariant I12 + Bugs 7, 8 & 20: No Uncaught Crashes on Hostile Predicates/Inputs", () => {
  test("throwing refine predicate & wrong-typed encode input return clean false / Result errors in BOTH Ref and AOT", async () => {
    const ThrowRefineSchema = s
      .object({
        start: s.codec.isoDateTime(),
        end: s.codec.isoDateTime(),
      })
      .refine(
        (v) => {
          if (v.start.getUTCFullYear() === 2099) throw new Error("predicate exploded");
          return v.end.getTime() > v.start.getTime();
        },
        { id: "validRange", message: "invalid range" },
      );

    const { mod, cleanup } = await compileAndLoadAot({ ThrowRefineSchema });
    try {
      const aIs = mod.isThrowRefine as (v: unknown) => boolean;
      const aDec = mod.decodeThrowRefine as (v: unknown) => {
        ok: boolean;
        issues?: readonly Issue[];
      };
      const aEnc = mod.encodeThrowRefine as (v: unknown) => {
        ok: boolean;
        issues?: readonly Issue[];
      };

      // 1. Throwing predicate inside is/decode/encode MUST NEVER throw uncaught!
      const boomWire = { start: "2099-01-01T00:00:00.000Z", end: "2099-01-02T00:00:00.000Z" };
      const boomDom = {
        start: new Date("2099-01-01T00:00:00.000Z"),
        end: new Date("2099-01-02T00:00:00.000Z"),
      };
      expect(refIs(ThrowRefineSchema, boomDom)).toBe(false);
      expect(aIs(boomDom)).toBe(false);
      expect(refDecode(ThrowRefineSchema, boomWire).ok).toBe(false);
      expect(aDec(boomWire).ok).toBe(false);
      expect(refEncode(ThrowRefineSchema, boomDom).ok).toBe(false);
      expect(aEnc(boomDom).ok).toBe(false);

      // 2. Bug H6: wrong-typed domain input to encode MUST validate inner FIRST (never throw TypeError in refine!)
      for (const wrongDom of [null, "bad", {}, { start: "not-a-date", end: null }]) {
        const rEnc = refEncode(ThrowRefineSchema as never, wrongDom as never);
        const gotEnc = aEnc(wrongDom);
        expect(rEnc.ok).toBe(false);
        expect(gotEnc.ok).toBe(false);
        if (!rEnc.ok && !gotEnc.ok) {
          expect(gotEnc.issues?.length ?? 0).toBeGreaterThan(0);
        }
      }
    } finally {
      await cleanup();
    }

    // 3. Bug M9: throwing predicate inside async refinement returns { ok: false }, never unhandled rejection!
    const asyncPipe = asyncSchema(s.string())
      .transform(s.string(), async (x) => {
        await Promise.resolve();
        return x;
      })
      .refine(async () => {
        await Promise.resolve();
        throw new Error("async check failed");
      });
    for (const input of ["", "hi", "abc", "💬"]) {
      const res = await asyncPipe.decode(input);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues[0]?.message).toBe("async check failed");
    }
  });
});

// ============================================================================
// I13 + Bug 12: deepEqual Equivalence Relation & Unique Array Soundness
// ============================================================================
describe("Invariant I13 + Bug 12: deepEqual Equivalence Relation & Cycle Safety", () => {
  test("reflexivity, symmetry, Date vs {}, Set, Map, RegExp & cyclic object termination", () => {
    const cycA: Record<string, unknown> = { x: 1 };
    cycA.self = cycA;
    const cycB: Record<string, unknown> = { x: 1 };
    cycB.self = cycB;
    const cycC: Record<string, unknown> = { x: 2 };
    cycC.self = cycC;

    const pool: unknown[] = [
      null,
      undefined,
      0,
      -0,
      1,
      Number.NaN,
      "a",
      true,
      {},
      { a: 1 },
      [],
      [1, 2],
      new Date(0),
      new Date(1000),
      new Date(Number.NaN),
      /abc/g,
      /abc/i,
      new Set([1, 2]),
      new Set([2, 1]),
      new Set([1, 3]),
      new Map([["a", 1]]),
      new Map([["a", 2]]),
      cycA,
      cycB,
      cycC,
    ];

    // Reflexivity & symmetry across ALL pairs (625 checks)
    for (let i = 0; i < pool.length; i++) {
      expect(deepEqual(pool[i], pool[i])).toBe(true);
      for (let j = i + 1; j < pool.length; j++) {
        expect(deepEqual(pool[i], pool[j])).toBe(deepEqual(pool[j], pool[i]));
      }
    }

    // Explicit M4 counterexamples:
    expect(deepEqual(new Date(0), {})).toBe(false);
    expect(deepEqual(new Date(0), new Date(1000))).toBe(false);
    expect(deepEqual(new Date(Number.NaN), new Date(Number.NaN))).toBe(true);
    expect(deepEqual(/abc/g, /abc/i)).toBe(false);
    expect(deepEqual(/abc/g, {})).toBe(false);
    expect(deepEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true);
    expect(deepEqual(new Set([1, 2]), new Set([1, 3]))).toBe(false);
    expect(deepEqual(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
    expect(deepEqual(cycA, cycB)).toBe(true);
    expect(deepEqual(cycA, cycC)).toBe(false);

    // array({ unique: true }) with distinct Dates MUST pass (previously Date vs Date equaled true!)
    const DateArr = s.array(s.date(), { unique: true });
    expect(DateArr.is([new Date(0), new Date(1000)])).toBe(true);
    expect(DateArr.is([new Date(1000), new Date(1000)])).toBe(false);
  });
});

// ============================================================================
// I14 + Bug 20: Dev-vs-Bundled s.compile Parity, Regex/ASI Lexer & Name Disambiguation
// ============================================================================
describe("Invariant I14 + Bug 20: Dev-vs-Bundled Contract Parity & Driver Edge Cases", () => {
  test("dev s.compile and AOT-transformed s.compile expose identical method surface, survive regex literals & ASI, and disambiguate User vs UserSchema", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-driver-"));
    try {
      const corePath = path.resolve("src/index.ts");
      const runtimePath = path.resolve("src/runtime/index.ts");
      const srcFile = path.join(tmpDir, "asi-regex.ts");
      const outFile = path.join(tmpDir, "asi-regex.out.ts");

      // Regex literal containing `)` and `"` + semicolon-free ASI statements!
      const source = `import { s } from ${JSON.stringify(corePath)}

export const RegexAsi = s.compile(
  s.object({
    expr: s.string({ pattern: /^a\\)b"c$/ }),
    count: s.int({ min: 1 }),
  }),
)
export const afterAsi = 42
`;
      await fsp.writeFile(srcFile, source, "utf8");
      const tr = await transformInFileCompile(source, srcFile, {
        coreImport: corePath,
        runtimeImport: runtimePath,
      });
      expect(tr).not.toBeNull();
      expect(tr!.compiledCount).toBe(1);
      await fsp.writeFile(outFile, tr!.code, "utf8");

      const aotMod = (await import(outFile)) as {
        RegexAsi: Record<string, unknown>;
        afterAsi: number;
      };
      const devCompiled = s.compile(
        s.object({
          expr: s.string({ pattern: /^a\)b"c$/ }),
          count: s.int({ min: 1 }),
        }),
      );

      // Exact own-property parity between dev s.compile and bundled AOT s.compile!
      expect(Object.keys(aotMod.RegexAsi).sort()).toEqual(Object.keys(devCompiled).sort());
      expect(aotMod.afterAsi).toBe(42);
      expect((aotMod.RegexAsi.is as (v: unknown) => boolean)({ expr: 'a)b"c', count: 2 })).toBe(
        true,
      );
      expect((aotMod.RegexAsi.is as (v: unknown) => boolean)({ expr: "nope", count: 2 })).toBe(
        false,
      );

      // compile-module.ts: exporting BOTH `User` and `UserSchema` disambiguates without duplicate identifiers!
      const dupCode = emitSchemasModule(
        {
          User: s.object({ id: s.int() }),
          UserSchema: s.object({ email: s.email() }),
        },
        {
          schemaModuleImport: "./unused.ts",
          runtimeImport: runtimePath,
          coreImport: corePath,
          ts: false,
        },
      );
      const dupFile = path.join(tmpDir, "dup.mjs");
      await fsp.writeFile(dupFile, dupCode, "utf8");
      const dupMod = (await import(dupFile)) as {
        isUser: (v: unknown) => boolean;
        isUser_1: (v: unknown) => boolean;
      };
      expect(dupMod.isUser({ id: 1 })).toBe(true);
      expect(dupMod.isUser_1({ email: "a@b.com" })).toBe(true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// I15 + Bug 1: Exact Decimal checkMultipleOf Property & Stateful /g /y Regex Property
// ============================================================================
describe("Invariant I15 + Bug 1: Exact Decimal Arithmetic & Stateful RegExp Invariance", () => {
  test("checkMultipleOf matches generated multiples and half-step perturbations", () => {
    const rng = createRng(0x15151515);
    const steps: readonly [number, number][] = [
      [1, 1],
      [2, 1],
      [5, 1],
      [0.1, 10],
      [0.2, 10],
      [0.25, 100],
      [0.01, 100],
      [0.001, 1000],
      [0.125, 1000],
      [1.5, 10],
    ];

    for (let i = 0; i < 500; i++) {
      const [step, scale] = pick(rng, steps);
      const k = Math.floor((rng() - 0.5) * 2000);
      const exactMultiple = Number(((k * Math.round(step * scale)) / scale).toFixed(6));
      expect(checkMultipleOf(exactMultiple, step)).toBe(true);

      // Perturb by half a step (for steps >= 0.01) -> MUST be false!
      if (step >= 0.01) {
        const halfOff = Number((exactMultiple + step / 2).toFixed(6));
        if (Math.abs(halfOff - exactMultiple) > 1e-9) {
          expect(checkMultipleOf(halfOff, step)).toBe(false);
        }
      }
    }

    // Invalid step / non-finite values always false
    expect(checkMultipleOf(10, 0)).toBe(false);
    expect(checkMultipleOf(10, -1)).toBe(false);
    expect(checkMultipleOf(Number.NaN, 1)).toBe(false);
    expect(checkMultipleOf(Number.POSITIVE_INFINITY, 1)).toBe(false);
  });

  test("I15: independent common-denominator oracle covers the entire decimal exponent range", () => {
    // Expand the shortest round-tripping decimal representation to an integer
    // in units of 1e-324. No production parsing or modular arithmetic is used.
    function units(n: number): bigint {
      const [mantissa, exponent = "0"] = Math.abs(n).toString().split("e");
      const [whole, fraction = ""] = mantissa!.split(".");
      return BigInt(whole + fraction) * 10n ** BigInt(324 + Number(exponent) - fraction.length);
    }
    const rng = createRng(0xdec1a1);
    const divisors = [Number.MIN_VALUE, 1e-300, 1e-10, 0.001, 0.3, 1, 3, 1e30, Number.MAX_VALUE];
    for (let exponent = -324; exponent <= 308; exponent++) {
      const n = Number(`${1 + rng() * 0.7}e${exponent}`);
      const d = Number(`${1 + rng() * 0.7}e${Math.floor(rng() * 618) - 310}`);
      for (const divisor of [...divisors, d]) {
        expect(checkMultipleOf(exponent % 2 ? -n : n, divisor)).toBe(
          units(n) % units(divisor) === 0n,
        );
      }
    }
  });

  test("Bug 1: stateful /g and /y RegExp patterns remain pure and idempotent over 50 repeated calls", () => {
    const SchemaGY = s.object({
      g: s.string({ pattern: /^[a-z]+\d+$/g }),
      y: s.string({ pattern: /^[A-Z]+_\d+$/y }),
    });
    const good = { g: "abc42", y: "XYZ_99" };
    for (let i = 0; i < 50; i++) {
      expect(SchemaGY.is(good)).toBe(true);
      expect(SchemaGY.decode(good).ok).toBe(true);
      expect(SchemaGY.is({ g: "bad", y: "XYZ_99" })).toBe(false);
    }
  });
});

// ============================================================================
// T3 Regressions: I2 Fast-Plan Replay Flip & I40 Shared Object DAG Performance
// ============================================================================
describe("T3 Regressions: I2 Fast-Plan Replay & I40 Shared Object DAG", () => {
  test("I2: fast-plan refDecode and refEncode never flip a failed initial pass into ok: true on replay", async () => {
    let decCalls = 0;
    const FlipDecodeObj = s.object({ n: s.int() }).refine(() => decCalls++ > 0, {
      id: "flipDecodeObj",
      message: "flips on replay",
    });
    const FlipDecodeInt = s.int().refine(() => decCalls++ > 0, {
      id: "flipDecodeInt",
      message: "flips on replay",
    });
    const FlipEncodeObj = s.object({ n: s.int() });

    const decObjRes = refDecode(FlipDecodeObj, { n: 1 });
    expect(decObjRes.ok).toBe(false);
    if (!decObjRes.ok) {
      expect(decObjRes.issues.length).toBeGreaterThanOrEqual(1);
      expect(decObjRes.issues[0]?.message).toBe("Validation failed during the initial pass");
    }

    decCalls = 0;
    const decIntRes = refDecode(FlipDecodeInt, 42);
    expect(decIntRes.ok).toBe(false);
    if (!decIntRes.ok) {
      expect(decIntRes.issues.length).toBeGreaterThanOrEqual(1);
      expect(decIntRes.issues[0]?.message).toBe("Validation failed during the initial pass");
    }

    let encReads = 0;
    const flappyInput = {
      get n() {
        return encReads++ === 0 ? ("bad" as unknown as number) : 1;
      },
    };
    const encRes = refEncode(FlipEncodeObj, flappyInput);
    expect(encRes.ok).toBe(false);
    if (!encRes.ok) {
      expect(encRes.issues.length).toBeGreaterThanOrEqual(1);
      expect(encRes.issues[0]?.message).toBe("Validation failed during the initial pass");
    }

    // Verify exact Ref === AOT parity on both replay-flip scenarios
    const { mod, cleanup } = await compileAndLoadAot({ FlipDecodeObj, FlipEncodeObj });
    try {
      decCalls = 0;
      const aotDec = (
        mod.decodeFlipDecodeObj as (v: unknown) => { ok: boolean; issues?: readonly Issue[] }
      )({ n: 1 });
      expect(aotDec).toEqual(decObjRes);

      encReads = 0;
      const aotEnc = (
        mod.encodeFlipEncodeObj as (v: unknown) => { ok: boolean; issues?: readonly Issue[] }
      )(flappyInput);
      expect(aotEnc).toEqual(encRes);
    } finally {
      await cleanup();
    }
  });

  test("I40: 27-level shared binary object DAG completes refIs and refDecode without exponential blowup", () => {
    let cur: AnySchema = s.object({ v: s.int() });
    for (let i = 0; i < 27; i++) cur = s.object({ a: cur, b: cur });

    const start = performance.now();
    expect(refIs(cur, null)).toBe(false);
    const dec = refDecode(cur, null);
    const elapsedMs = performance.now() - start;

    expect(dec.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(200);
  }, 5000);
});
