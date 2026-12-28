import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { s, toJsonSchema, type AnySchema, type Result } from "../../src/index.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { compileAndLoadAot } from "./property-support.ts";

type ExecSchema = AnySchema & {
  readonly is: (v: unknown) => boolean;
  readonly decode: (v: unknown) => Result<unknown>;
  readonly encode?: ((v: never) => Result<unknown>) | undefined;
  readonly stringify: (v: never) => string;
  readonly validateStringify: (v: unknown) => Result<string>;
};

describe("Targeted Coverage: Decision Tree, FastPlan, irToTsType & Audit/Diff", () => {
  test("decision-tree key-type partitioning and exotic root tags match Ref === AOT", async () => {
    // Non-literal object union partitioned purely by field `v` root type across 8 distinct buckets
    const KeyTypeUnion = s.union([
      s.object({ v: s.string(), tag: s.string() }),
      s.object({ v: s.int(), tag: s.string() }),
      s.object({ v: s.boolean(), tag: s.string() }),
      s.object({ v: s.bigint(), tag: s.string() }),
      s.object({ v: s.null(), tag: s.string() }),
      s.object({ v: s.undefined(), tag: s.string() }),
      s.object({ v: s.array(s.int()), tag: s.string() }),
      s.object({ v: s.object({ nested: s.string() }), tag: s.string() }),
    ]);

    // Nested two-level key-type split (first by `a`, then by `b`)
    const NestedKeyTypeUnion = s.union([
      s.object({ a: s.string(), b: s.int(), payload: s.literal("s-i") }),
      s.object({ a: s.string(), b: s.boolean(), payload: s.literal("s-b") }),
      s.object({ a: s.number(), b: s.string(), payload: s.literal("n-s") }),
    ]);

    // Union combining bigint, undefined, never, mixed string/number enum, nullable, undefinable, default & catch
    const ExoticTagsUnion = s.union([
      s.never(),
      s.bigint(),
      s.enum(["alpha", 7] as const),
      s.string().nullable(),
      s.boolean().undefinable(),
    ]);
    const DefaultedUnion = s.union([s.int().default(10), s.string()]);
    const CaughtUnion = s.union([s.int(), s.string().catch("fallback")]);

    const schemas: Record<string, ExecSchema> = {
      KeyTypeUnion,
      NestedKeyTypeUnion,
      ExoticTagsUnion,
      DefaultedUnion,
      CaughtUnion,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      const keyTypeCases: readonly [unknown, boolean][] = [
        [{ v: "hi", tag: "s" }, true],
        [{ v: 42, tag: "n" }, true],
        [{ v: true, tag: "b" }, true],
        [{ v: 9n, tag: "bi" }, true],
        [{ v: null, tag: "nl" }, true],
        [{ v: undefined, tag: "u" }, true],
        [{ v: [1, 2], tag: "arr" }, true],
        [{ v: { nested: "ok" }, tag: "obj" }, true],
        [{ v: 1.5, tag: "non-int" }, false],
        [{ v: ["bad"], tag: "bad-arr" }, false],
        [{ v: { nested: 123 }, tag: "bad-obj" }, false],
        [{ v: Symbol("x"), tag: "sym" }, false],
        [{ tag: "missing-v" }, false],
      ];
      for (const [val, ok] of keyTypeCases) {
        expect(KeyTypeUnion.is(val)).toBe(ok);
        expect((mod.isKeyTypeUnion as (v: unknown) => boolean)(val)).toBe(ok);
        const rd = KeyTypeUnion.decode(val);
        expect(rd.ok).toBe(ok);
        expect((mod.decodeKeyTypeUnion as (v: unknown) => Result<unknown>)(val)).toEqual(rd);
        const re = KeyTypeUnion.encode(val as never);
        expect(re.ok).toBe(ok);
        expect((mod.encodeKeyTypeUnion as (v: unknown) => Result<unknown>)(val)).toEqual(re);
      }

      for (const [val, ok] of [
        [{ a: "x", b: 1, payload: "s-i" }, true],
        [{ a: "x", b: false, payload: "s-b" }, true],
        [{ a: 3.14, b: "y", payload: "n-s" }, true],
        [{ a: "x", b: "wrong", payload: "s-i" }, false],
        [{ a: 1, b: 2, payload: "n-s" }, false],
      ] as const) {
        expect(NestedKeyTypeUnion.is(val)).toBe(ok);
        expect((mod.isNestedKeyTypeUnion as (v: unknown) => boolean)(val)).toBe(ok);
        expect((mod.decodeNestedKeyTypeUnion as (v: unknown) => Result<unknown>)(val)).toEqual(
          NestedKeyTypeUnion.decode(val),
        );
      }

      for (const val of [5n, "alpha", 7, "hello", null, true, undefined, {}, 99, Symbol("s")]) {
        expect((mod.isExoticTagsUnion as (v: unknown) => boolean)(val)).toBe(
          ExoticTagsUnion.is(val),
        );
        expect((mod.decodeExoticTagsUnion as (v: unknown) => Result<unknown>)(val)).toEqual(
          ExoticTagsUnion.decode(val),
        );
      }

      // DefaultedUnion: undefined hits defaulted int branch on wire -> 10; domain `is(undefined)` is false
      expect(DefaultedUnion.decode(undefined)).toEqual({ ok: true, value: 10 });
      expect((mod.decodeDefaultedUnion as (v: unknown) => Result<unknown>)(undefined)).toEqual({
        ok: true,
        value: 10,
      });
      expect(DefaultedUnion.is(undefined)).toBe(false);
      expect((mod.isDefaultedUnion as (v: unknown) => boolean)(undefined)).toBe(false);

      // CaughtUnion: int wins first, non-int/non-string falls through to catch branch on wire
      expect(CaughtUnion.decode(5)).toEqual({ ok: true, value: 5 });
      expect((mod.decodeCaughtUnion as (v: unknown) => Result<unknown>)(5)).toEqual({
        ok: true,
        value: 5,
      });
      expect(CaughtUnion.decode({ weird: true })).toEqual({ ok: true, value: "fallback" });
      expect((mod.decodeCaughtUnion as (v: unknown) => Result<unknown>)({ weird: true })).toEqual({
        ok: true,
        value: "fallback",
      });
      expect(CaughtUnion.is({ weird: true })).toBe(false);
      expect((mod.isCaughtUnion as (v: unknown) => boolean)({ weird: true })).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("Ref fast-plan object decode and stringify paths match AOT identically", async () => {
    const FourField = s.object({
      a: s.int(),
      b: s.string(),
      c: s.boolean(),
      d: s.number(),
    });
    const ThreeFieldTagged = s.object({
      kind: s.literal("evt"),
      id: s.int(),
      name: s.string(),
    });
    const FiveFieldFixed = s.object({
      id: s.uuid(),
      count: s.int(),
      score: s.number({ finite: false }),
      flag: s.boolean(),
      tag: s.enum(["ok", 'a"b', "line\nbreak"] as const),
    });
    // Triggers fixed + trailing optional fast stringify & empty object fast stringify
    const WithTrailingOpt = s.object({
      req: s.string(),
      numEnum: s.enum([1, 2, 3] as const),
      optA: s.int().optional(),
      optB: s.string().optional(),
    });
    const EmptyObj = s.object({});
    // Triggers builtin codec, array, nullable, undefinable, readonly & refine fast stringify
    const FastStringifyCodecs = s.object({
      intStr: s.codec.intString(),
      numStr: s.codec.numberString(),
      dt: s.codec.isoDateTime(),
      day: s.codec.isoDate(),
      big: s.codec.bigintString(),
      nums: s.array(s.int()),
      maybe: s.string().nullable(),
      undef: s.int().undefinable(),
      ro: s.string().readonly(),
      pos: s.int().refine((n) => n > 0, "positive"),
    });

    const schemas: Record<string, ExecSchema> = {
      FourField,
      ThreeFieldTagged,
      FiveFieldFixed,
      WithTrailingOpt,
      EmptyObj,
      FastStringifyCodecs,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      // 4-field & 3-field: valid plain, null-prototype, inherited prototype rejection, and Array rejection
      const nullProto4 = Object.assign(Object.create(null) as Record<string, unknown>, {
        a: 1,
        b: "x",
        c: true,
        d: 2.5,
      });
      const inherited4 = Object.create({ a: 1, b: "x", c: true, d: 2.5 }) as unknown;
      const arr4 = Object.assign([], { a: 1, b: "x", c: true, d: 2.5 });
      for (const [val, ok] of [
        [{ a: 1, b: "x", c: true, d: 2.5 }, true],
        [nullProto4, true],
        [inherited4, false],
        [arr4, false],
        [{ a: 1, b: "x", c: true, d: "bad" }, false],
      ] as const) {
        expect(FourField.is(val)).toBe(ok);
        expect((mod.isFourField as (v: unknown) => boolean)(val)).toBe(ok);
        const rd = FourField.decode(val);
        expect(rd.ok).toBe(ok);
        expect((mod.decodeFourField as (v: unknown) => Result<unknown>)(val)).toEqual(rd);
      }

      const nullProto3 = Object.assign(Object.create(null) as Record<string, unknown>, {
        kind: "evt",
        id: 7,
        name: "go",
      });
      const inherited3 = Object.create({ kind: "evt", id: 7, name: "go" }) as unknown;
      const arr3 = Object.assign([], { kind: "evt", id: 7, name: "go" });
      for (const [val, ok] of [
        [{ kind: "evt", id: 7, name: "go" }, true],
        [nullProto3, true],
        [inherited3, false],
        [arr3, false],
        [{ kind: "other", id: 7, name: "go" }, false],
      ] as const) {
        expect(ThreeFieldTagged.is(val)).toBe(ok);
        expect((mod.isThreeFieldTagged as (v: unknown) => boolean)(val)).toBe(ok);
        const rd = ThreeFieldTagged.decode(val);
        expect(rd.ok).toBe(ok);
        expect((mod.decodeThreeFieldTagged as (v: unknown) => Result<unknown>)(val)).toEqual(rd);
      }

      // 5-field unrolled fast stringify including non-finite numbers and escaped enum values
      for (const sample of [
        {
          id: "550e8400-e29b-41d4-a716-446655440000",
          count: 3,
          score: 1.5,
          flag: true,
          tag: "ok" as const,
        },
        {
          id: "550e8400-e29b-41d4-a716-446655440000",
          count: 0,
          score: Number.POSITIVE_INFINITY,
          flag: false,
          tag: 'a"b' as const,
        },
        {
          id: "550e8400-e29b-41d4-a716-446655440000",
          count: -1,
          score: Number.NEGATIVE_INFINITY,
          flag: true,
          tag: "line\nbreak" as const,
        },
      ]) {
        const refStr = FiveFieldFixed.stringify(sample);
        const aotStr = (mod.stringifyFiveFieldFixed as (v: unknown) => string)(sample);
        expect(aotStr).toBe(refStr);
        expect(FiveFieldFixed.validateStringify(sample)).toEqual({ ok: true, value: refStr });
        expect(
          (mod.validateStringifyFiveFieldFixed as (v: unknown) => Result<string>)(sample),
        ).toEqual({ ok: true, value: refStr });
        expect(JSON.parse(refStr)).toEqual({
          ...sample,
          score: Number.isFinite(sample.score) ? sample.score : null,
        });
      }

      // Fixed + trailing optionals & empty object fast stringify
      for (const sample of [
        { req: "a", numEnum: 1 as const },
        { req: "a", numEnum: 2 as const, optA: 10 },
        { req: "a", numEnum: 3 as const, optB: 'z"y' },
        { req: "a", numEnum: 1 as const, optA: 5, optB: "hi" },
      ]) {
        const refStr = WithTrailingOpt.stringify(sample);
        expect((mod.stringifyWithTrailingOpt as (v: unknown) => string)(sample)).toBe(refStr);
        expect(
          (mod.validateStringifyWithTrailingOpt as (v: unknown) => Result<string>)(sample),
        ).toEqual(WithTrailingOpt.validateStringify(sample));
      }
      expect(EmptyObj.stringify({})).toBe("{}");
      expect((mod.stringifyEmptyObj as (v: unknown) => string)({})).toBe("{}");

      // Builtin codecs + containers fast stringify parity
      const codecSample = {
        intStr: 42,
        numStr: 3.25,
        dt: new Date("2026-06-15T12:34:56.789Z"),
        day: new Date("2026-06-15T00:00:00.000Z"),
        big: 9007199254740993n,
        nums: [1, 2, 3],
        maybe: null,
        undef: undefined,
        ro: "fixed",
        pos: 9,
      };
      const refCodecJson = FastStringifyCodecs.stringify(codecSample);
      const aotCodecJson = (mod.stringifyFastStringifyCodecs as (v: unknown) => string)(
        codecSample,
      );
      expect(aotCodecJson).toBe(refCodecJson);
      expect(JSON.parse(refCodecJson)).toEqual({
        intStr: "42",
        numStr: "3.25",
        dt: "2026-06-15T12:34:56.789Z",
        day: "2026-06-15",
        big: "9007199254740993",
        nums: [1, 2, 3],
        maybe: null,
        ro: "fixed",
        pos: 9,
      });
      expect(
        (mod.validateStringifyFastStringifyCodecs as (v: unknown) => Result<string>)(codecSample),
      ).toEqual(FastStringifyCodecs.validateStringify(codecSample));
    } finally {
      await cleanup();
    }
  });

  test("transformInFileCompile emits strict TS types for all IR node kinds and executes as AOT", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-all-ir-ts-"));
    try {
      const entry = path.join(tmpDir, "all-nodes.ts");
      const out = path.join(tmpDir, "all-nodes.aot.ts");
      const src = `import { s } from ${JSON.stringify(path.resolve("src/index.ts"))};

const Tree: any = s.recursive((self) => s.object({ v: s.int(), next: self.nullable() }), "Tree");

export const AllNodes = s.compile(
  s.object({
    big: s.bigint(),
    dt: s.date(),
    sym: s.symbol(),
    nil: s.null(),
    und: s.undefined(),
    unk: s.unknown(),
    litBig: s.literal(42n),
    opt: s.string().optional(),
    nul: s.int().nullable(),
    udf: s.boolean().undefinable(),
    def: s.string().default("d"),
    cat: s.int().catch(0),
    tup: s.tuple([s.string(), s.int()], s.boolean()),
    map: s.map(s.string(), s.int()),
    set: s.set(s.string()),
    xor: s.xor([s.object({ a: s.int() }), s.object({ b: s.string() })]),
    whenBoth: s.when(s.string(), { then: s.string(), else: s.int() }),
    whenOnly: s.when(s.string(), { then: s.string() }),
    tree: Tree,
    sBool: s.codec.stringBool(),
    cInt: s.coerce.int(),
    cNum: s.coerce.number(),
    cBig: s.coerce.bigint(),
    cBool: s.coerce.boolean(),
    cDate: s.coerce.date(),
    cStr: s.coerce.string(),
  }),
  { strictAot: true },
);

export const NeverPlan = s.compile(s.never(), { strictAot: true });
export const TransformPlan = s.compile(
  s.string().transform(s.int(), (v) => v.length),
  { strictAot: true },
);
export const TransformKeyRec = s.compile(
  s.record(s.string().trim(), s.int()),
  { strictAot: true },
);
`;
      await fsp.writeFile(entry, src, "utf8");
      const transformed = await transformInFileCompile(src, entry, {
        strictAot: true,
        runtimeImport: path.resolve("src/runtime/index.ts"),
        coreImport: path.resolve("src/index.ts"),
      });
      expect(transformed).not.toBeNull();
      await fsp.writeFile(out, transformed!.code, "utf8");

      // Strict TS check on generated AOT module
      const check = Bun.spawnSync(["bun", "check", "--no-script", out]);
      expect(check.exitCode, check.stderr.toString() + check.stdout.toString()).toBe(0);

      // Runtime check on generated AOT module
      const mod = (await import(out)) as {
        AllNodes: { mode: string; decode: (v: unknown) => Result<unknown> };
        NeverPlan: { mode: string; is: (v: unknown) => boolean };
        TransformPlan: { mode: string; decode: (v: unknown) => Result<number> };
        TransformKeyRec: { mode: string; decode: (v: unknown) => Result<Record<string, number>> };
      };
      expect(mod.AllNodes.mode).toBe("aot");
      expect(mod.NeverPlan.mode).toBe("aot");
      expect(mod.NeverPlan.is("anything")).toBe(false);
      expect(mod.TransformPlan.mode).toBe("aot");
      expect(mod.TransformPlan.decode("abcd")).toEqual({ ok: true, value: 4 });
      expect(mod.TransformKeyRec.mode).toBe("aot");
      expect(mod.TransformKeyRec.decode({ " k ": 1 })).toEqual({ ok: true, value: { k: 1 } });

      const sample = {
        big: 10n,
        dt: new Date("2026-01-01T00:00:00.000Z"),
        sym: Symbol("s"),
        nil: null,
        und: undefined,
        unk: { any: 1 },
        litBig: 42n,
        nul: null,
        udf: true,
        cat: "bad",
        tup: ["h", 1, true, false],
        map: new Map([["a", 1]]),
        set: new Set(["x"]),
        xor: { a: 5 },
        whenBoth: "str",
        whenOnly: 123,
        tree: { v: 1, next: { v: 2, next: null } },
        sBool: "true",
        cInt: "7",
        cNum: "3.5",
        cBig: "99",
        cBool: "false",
        cDate: "2026-01-01T00:00:00.000Z",
        cStr: 123,
      };
      const res = mod.AllNodes.decode(sample);
      expect(res.ok).toBe(true);
      if (res.ok) {
        const val = res.value as Record<string, unknown>;
        expect(val.big).toBe(10n);
        expect(val.def).toBe("d");
        expect(val.cat).toBe(0);
        expect(val.sBool).toBe(true);
        expect(val.cInt).toBe(7);
        expect(val.cNum).toBe(3.5);
        expect(val.cBig).toBe(99n);
        expect(val.cBool).toBe(false);
        expect((val.cDate as Date).toISOString()).toBe("2026-01-01T00:00:00.000Z");
        expect(val.cStr).toBe("123");
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("diffSchemas and auditSchema cover string/number/bigint/date/array/tuple/record/map/set/xor/when/ReDoS", () => {
    // String constraints
    const fmtRemoved = diffSchemas(s.email(), s.string());
    expect(fmtRemoved.compatible).toBe(true);
    expect(fmtRemoved.safe.some((c) => c.code === "format_changed")).toBe(true);

    const fmtAdded = diffSchemas(s.string(), s.uuid());
    expect(fmtAdded.compatible).toBe(false);
    expect(fmtAdded.breaking.some((c) => c.code === "format_changed")).toBe(true);

    expect(
      diffSchemas(s.string({ pattern: /^[a-z]+$/ }), s.string()).safe.some(
        (c) => c.code === "pattern_changed",
      ),
    ).toBe(true);
    expect(
      diffSchemas(s.string(), s.string({ startsWith: "pre_" })).breaking.some(
        (c) => c.code === "startsWith_changed",
      ),
    ).toBe(true);
    expect(
      diffSchemas(s.string({ endsWith: "_ok" }), s.string()).safe.some(
        (c) => c.code === "endsWith_changed",
      ),
    ).toBe(true);
    expect(
      diffSchemas(s.string(), s.string({ includes: "@" })).breaking.some(
        (c) => c.code === "includes_changed",
      ),
    ).toBe(true);

    // Number flags
    expect(
      diffSchemas(s.number({ finite: false }), s.number({ finite: true })).breaking.some(
        (c) => c.code === "finite_changed",
      ),
    ).toBe(true);
    expect(diffSchemas(s.int(), s.number()).safe.some((c) => c.code === "int_changed")).toBe(true);
    expect(
      diffSchemas(s.int(), s.safeInt()).breaking.some((c) => c.code === "safe_int_changed"),
    ).toBe(true);
    expect(
      diffSchemas(s.number({ multipleOf: 2 }), s.number()).safe.some(
        (c) => c.code === "multiple_of_changed",
      ),
    ).toBe(true);

    // Bigint & Date bounds
    expect(diffSchemas(s.bigint({ min: 10n }), s.bigint({ min: 5n })).compatible).toBe(true);
    expect(diffSchemas(s.bigint({ max: 10n }), s.bigint({ max: 5n })).compatible).toBe(false);
    const d1 = new Date("2026-01-01T00:00:00.000Z");
    const d2 = new Date("2026-06-01T00:00:00.000Z");
    expect(diffSchemas(s.date({ min: d2 }), s.date({ min: d1 })).compatible).toBe(true);
    expect(diffSchemas(s.date({ min: d1 }), s.date({ min: d2 })).compatible).toBe(false);

    // Array unique + Tuple rest/length
    expect(
      diffSchemas(s.array(s.int()), s.array(s.int(), { unique: true })).breaking.some(
        (c) => c.code === "unique_changed",
      ),
    ).toBe(true);
    expect(
      diffSchemas(s.tuple([s.string()]), s.tuple([s.string(), s.int()])).breaking.some(
        (c) => c.code === "tuple_length_changed",
      ),
    ).toBe(true);
    const addedRest = diffSchemas(s.tuple([s.string()]), s.tuple([s.string()], s.int()));
    expect(addedRest.compatible).toBe(true);
    expect(addedRest.safe.some((c) => c.code === "added_tuple_rest")).toBe(true);
    const removedRest = diffSchemas(s.tuple([s.string()], s.int()), s.tuple([s.string()]));
    expect(removedRest.compatible).toBe(false);
    expect(removedRest.breaking.some((c) => c.code === "removed_tuple_rest")).toBe(true);

    // Record / Map / Set bounds
    expect(
      diffSchemas(
        s.record(s.string(), s.int(), { minProps: 1, maxProps: 5 }),
        s.record(s.string(), s.int(), { minProps: 0, maxProps: 10 }),
      ).compatible,
    ).toBe(true);
    expect(
      diffSchemas(
        s.record(s.string(), s.int(), { minProps: 0, maxProps: 10 }),
        s.record(s.string(), s.int(), { minProps: 2, maxProps: 10 }),
      ).compatible,
    ).toBe(false);
    expect(
      diffSchemas(s.map(s.string(), s.int(), { min: 2 }), s.map(s.string(), s.int(), { min: 1 }))
        .compatible,
    ).toBe(true);
    expect(
      diffSchemas(s.map(s.string(), s.int(), { max: 5 }), s.map(s.string(), s.int(), { max: 2 }))
        .compatible,
    ).toBe(false);
    expect(diffSchemas(s.set(s.int(), { min: 2 }), s.set(s.int(), { min: 1 })).compatible).toBe(
      true,
    );
    expect(diffSchemas(s.set(s.int(), { max: 5 }), s.set(s.int(), { max: 2 })).compatible).toBe(
      false,
    );

    // xor & conditional diffing
    expect(
      diffSchemas(s.xor([s.string(), s.int()]), s.xor([s.string(), s.number()])).compatible,
    ).toBe(true);
    expect(
      diffSchemas(
        s.when(s.string(), { then: s.string({ min: 1 }), else: s.int() }),
        s.when(s.string(), { then: s.string({ min: 5 }), else: s.int() }),
      ).compatible,
    ).toBe(false);

    // auditSchema: ReDoS warn vs error, non_encodable, unsatisfiable, unguarded_recursion, LLM unsupported containers
    const redosSchema = s.string({ pattern: /^(a+)+$/ });
    const redosWarn = auditSchema(redosSchema);
    expect(redosWarn.ok).toBe(true);
    expect(redosWarn.warnings.some((f) => f.code === "redos_risk")).toBe(true);
    const redosErr = auditSchema(redosSchema, { rejectReDoS: true });
    expect(redosErr.ok).toBe(false);
    expect(redosErr.errors.some((f) => f.code === "redos_risk")).toBe(true);

    const nonEnc = auditSchema(s.string().transform(s.int(), (x) => x.length));
    expect(nonEnc.findings.some((f) => f.code === "non_encodable")).toBe(true);

    const unsat = auditSchema(s.string({ min: 5, max: 2 }));
    expect(unsat.ok).toBe(false);
    expect(unsat.errors.some((f) => f.code === "unsatisfiable")).toBe(true);

    const unguarded = auditSchema(s.recursive((self) => self, "Loop"));
    expect(unguarded.ok).toBe(false);
    expect(unguarded.errors.some((f) => f.code === "unguarded_recursion")).toBe(true);

    const llmBad = auditSchema(
      s.object({
        m: s.map(s.string(), s.int()),
        st: s.set(s.string()),
        sym: s.symbol(),
      }),
      { llm: true },
    );
    expect(
      llmBad.findings.filter((f) => f.code === "llm_unsupported_type").length,
    ).toBeGreaterThanOrEqual(3);

    // Built-in custom-wire codecs project accurate JSON wire types (and preserve metadata)
    const draft = "https://json-schema.org/draft/2020-12/schema";
    expect(toJsonSchema(s.codec.jsonString().describe("encoded payload"))).toEqual({
      $schema: draft,
      type: "string",
      description: "encoded payload",
    });
    expect(toJsonSchema(s.codec.stringBool())).toEqual({
      $schema: draft,
      anyOf: [{ type: "boolean" }, { type: "string" }],
    });
    expect(toJsonSchema(s.coerce.int())).toEqual({
      $schema: draft,
      anyOf: [{ type: "integer" }, { type: "string" }],
    });
    expect(toJsonSchema(s.coerce.bigint())).toEqual({
      $schema: draft,
      anyOf: [{ type: "integer" }, { type: "string" }],
    });
    expect(toJsonSchema(s.coerce.number())).toEqual({
      $schema: draft,
      anyOf: [{ type: "number" }, { type: "string" }],
    });
    expect(toJsonSchema(s.coerce.boolean())).toEqual({
      $schema: draft,
      anyOf: [{ type: "boolean" }, { type: "integer", enum: [0, 1] }, { type: "string" }],
    });
    expect(toJsonSchema(s.coerce.date())).toEqual({
      $schema: draft,
      anyOf: [{ type: "string" }, { type: "number" }],
    });
    expect(toJsonSchema(s.coerce.string())).toEqual({
      $schema: draft,
      anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
    });
    // Domain side still projects domain schema (not wire)
    expect(toJsonSchema(s.codec.jsonString(s.object({ id: s.int() })), { side: "domain" })).toEqual(
      {
        $schema: draft,
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
      },
    );
  });
});
