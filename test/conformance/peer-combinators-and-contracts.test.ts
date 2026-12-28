import { describe, expect, test } from "bun:test";
import {
  s,
  ValidationError,
  flattenIssues,
  formatIssue,
  formatIssues,
  formatPath,
  summarizeIssues,
  toJsonSchema,
  treeifyIssues,
  type AnySchema,
  type Issue,
  type Result,
} from "../../src/index.ts";
import { asyncSchema } from "../../src/async/index.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import { analyzeSchema, SchemaCompileError } from "../../src/compiler/mid/analyze.ts";
import { toStandardSchema } from "../../src/standard/index.ts";
import { compileAndLoadAot } from "./property-support.ts";

type ExecSchema = AnySchema & {
  readonly is: (v: unknown) => boolean;
  readonly decode: (v: unknown) => Result<unknown>;
  readonly parse: (v: unknown) => unknown;
  readonly encode?: ((v: never) => Result<unknown>) | undefined;
};

describe("Peer-Library Conformance: Derivations, Standard Schema, Async, Containers, Errors & Diagnostics", () => {
  test("Category 4: object derivations (.pick/.omit/.partial/.extend/.merge/.strict/.passthrough/.strip) are immutable", async () => {
    const Base = s.object({
      id: s.uuid(),
      name: s.string().trim(),
      role: s.enum(["admin", "user"]).default("user"),
      bio: s.string().undefinable().optional(),
      note: s.string().nullable().optional(),
    });

    const Extended = Base.extend({ age: s.int({ min: 0 }) }).strict();
    const Picked = Base.pick(["id", "role"]);
    const Omitted = Base.omit(["name"]).passthrough();
    const Merged = Base.merge(s.object({ name: s.string({ min: 1 }), active: s.boolean() }));
    const Patched = Base.partial();

    const schemas: Record<string, ExecSchema> = {
      Base,
      Extended,
      Picked,
      Omitted,
      Merged,
      Patched,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      const uuid = "550e8400-e29b-41d4-a716-446655440000";

      // Original Base was NOT mutated by .strict(), .extend(), .partial(), or .merge()
      expect(Base.decode({ id: uuid, name: " Ada ", extra: 1 })).toEqual({
        ok: true,
        value: { id: uuid, name: "Ada", role: "user" },
      });
      expect(Base.encode).toBeUndefined(); // Base still has .trim()

      // Extended is strict and requires age
      expect(Extended.decode({ id: uuid, name: "Ada", age: 30, extra: 1 }).ok).toBe(false);
      expect(
        (mod.decodeExtended as (v: unknown) => Result<unknown>)({
          id: uuid,
          name: " Ada ",
          age: 30,
        }),
      ).toEqual(Extended.decode({ id: uuid, name: " Ada ", age: 30 }));

      // Picked & Omitted dropped the one-way .trim() field -> encode restored!
      expect(typeof Picked.encode).toBe("function");
      expect(typeof Omitted.encode).toBe("function");
      expect(Omitted.decode({ id: uuid, keepExtra: 99 }) as unknown).toEqual({
        ok: true,
        value: { id: uuid, role: "user", keepExtra: 99 },
      });
      expect(
        (mod.decodeOmitted as (v: unknown) => Result<unknown>)({ id: uuid, keepExtra: 99 }),
      ).toEqual(Omitted.decode({ id: uuid, keepExtra: 99 }));

      // Merged replaced one-way `name` with reversible string -> encode restored!
      expect(typeof Merged.encode).toBe("function");
      const mergedOk = Merged.decode({ id: uuid, name: "Ada", active: true });
      expect(mergedOk).toEqual({
        ok: true,
        value: { id: uuid, name: "Ada", role: "user", active: true },
      });
      expect(
        (mod.decodeMerged as (v: unknown) => Result<unknown>)({
          id: uuid,
          name: "Ada",
          active: true,
        }),
      ).toEqual(mergedOk);

      // Patched removes defaults: empty {} stays {}, explicit undefined only accepted for undefinable `bio`
      expect(Patched.decode({})).toEqual({ ok: true, value: {} });
      expect((mod.decodePatched as (v: unknown) => Result<unknown>)({})).toEqual({
        ok: true,
        value: {},
      });
      expect(Patched.decode({ bio: undefined })).toEqual({ ok: true, value: { bio: undefined } });
      expect(Patched.decode({ role: undefined }).ok).toBe(false);
      expect((mod.decodePatched as (v: unknown) => Result<unknown>)({ role: undefined }).ok).toBe(
        false,
      );
      expect(Patched.decode({ note: null })).toEqual({ ok: true, value: { note: null } });
    } finally {
      await cleanup();
    }
  });

  test("Category 6: Standard Schema v1 & Standard JSON Schema v1 full contract (sync, async, AOT, binary)", async () => {
    const User = s.object({
      id: s.uuid(),
      tags: s.array(s.nonEmpty()),
      avatar: s.file({ minSize: 1, mime: "image/png" }).optional(),
    });
    const Compiled = s.compile(User, { methods: ["decode"], jsonSchema: true });
    const Adapted = toStandardSchema(User);
    const AsyncUser = asyncSchema(User).refine((u) => Promise.resolve(u.tags.length <= 2), {
      message: "Too many tags",
      path: ["tags"],
    });

    for (const target of [User, Compiled, Adapted]) {
      const std = target["~standard"];
      expect(std.version).toBe(1);
      expect(std.vendor).toBe("schemora");

      const ok = std.validate({
        id: "550e8400-e29b-41d4-a716-446655440000",
        tags: ["a"],
        avatar: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
      });
      // Sync schemas MUST return synchronously (not a Promise)
      expect(ok instanceof Promise).toBe(false);
      expect(ok.issues).toBeUndefined();
      expect("value" in ok && ok.value.tags).toEqual(["a"]);

      const bad = std.validate({ id: "bad", tags: [""] });
      expect(bad instanceof Promise).toBe(false);
      expect(bad.issues?.length).toBe(2);
      expect(bad.issues?.[0]?.path).toEqual(["id"]);
      expect(typeof bad.issues?.[0]?.message).toBe("string");
      expect(bad.issues?.[1]?.path).toEqual(["tags", 0]);
    }

    // Standard JSON Schema input/output projections and unsupported target rejection
    for (const jsonTarget of [Compiled["~standard"].jsonSchema, Adapted["~standard"].jsonSchema]) {
      const draft = jsonTarget.input({ target: "draft-2020-12" });
      expect(draft.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      const llm = jsonTarget.output({ target: "llm-strict" });
      expect(llm.additionalProperties).toBe(false);
      expect(() => jsonTarget.input({ target: "draft-07" })).toThrow(RangeError);
      expect(() => jsonTarget.output({ target: "openapi-3.0" })).toThrow(RangeError);
    }

    // Async Standard Schema returns a Promise
    const asyncPromise = AsyncUser["~standard"].validate({
      id: "550e8400-e29b-41d4-a716-446655440000",
      tags: ["a", "b", "c"],
    });
    expect(asyncPromise instanceof Promise).toBe(true);
    const asyncRes = await asyncPromise;
    expect(asyncRes.issues).toEqual([{ message: "Too many tags", path: ["tags"] }]);
  });

  test("Category 7: asyncSchema multi-step chaining, short-circuit, non-Error throws, parse(), AOT & concurrency", async () => {
    const Base = s.object({ id: s.codec.intString({ min: 1 }), name: s.string({ min: 1 }) });
    const { mod, cleanup } = await compileAndLoadAot({ Base });
    try {
      const aotDecoder = {
        decode: mod.decodeBase as (v: unknown) => Result<{ id: number; name: string }>,
        "~standard": Base["~standard"],
      };

      let step1Calls = 0;
      let step2Calls = 0;
      const Pipeline = asyncSchema(aotDecoder)
        .refine(
          async (u) => {
            step1Calls++;
            await Promise.resolve();
            return u.id !== 13;
          },
          { message: "Forbidden id", path: ["id"] },
        )
        .transform(s.object({ id: s.int(), upper: s.string({ min: 2 }) }), (u) => {
          step2Calls++;
          return Promise.resolve({ id: u.id, upper: u.name.toUpperCase() });
        });

      // Sync failure MUST short-circuit before step 1 or step 2
      const syncFail = await Pipeline.decode({ id: "0", name: "ab" });
      expect(syncFail.ok).toBe(false);
      expect(step1Calls).toBe(0);
      expect(step2Calls).toBe(0);
      await expect(Pipeline.parse({ id: "0", name: "ab" })).rejects.toThrow(ValidationError);

      // Async step 1 failure MUST short-circuit before step 2
      const step1Fail = await Pipeline.decode({ id: "13", name: "ab" });
      expect(step1Fail.ok).toBe(false);
      expect(step1Calls).toBe(1);
      expect(step2Calls).toBe(0);
      await expect(Pipeline.parse({ id: "13", name: "ab" })).rejects.toThrow(ValidationError);

      // Step 2 output schema validation runs on transformed value
      const step2Fail = await Pipeline.decode({ id: "5", name: "a" });
      expect(step2Fail.ok).toBe(false);
      if (!step2Fail.ok) expect(step2Fail.issues[0]?.path).toEqual(["upper"]);

      // Non-Error rejections & rejected promises capture fallback message/id/path cleanly
      const rejectWith = (reject: (reason?: unknown) => void, value: unknown) => reject(value);
      const NonErrThrow = asyncSchema(s.string()).refine(
        () => new Promise<boolean>((_resolve, reject) => rejectWith(reject, "raw-string-boom")),
        { id: "rawThrow", path: ["field"] },
      );
      const rawRes = await NonErrThrow.decode("ok");
      expect(rawRes).toEqual({
        ok: false,
        issues: [{ code: "custom", path: ["field"], message: "rawThrow" }],
      });

      const RejectedTransform = asyncSchema(s.string()).transform(s.int(), () =>
        Promise.reject(new Error("downstream failed")),
      );
      const rejRes = await RejectedTransform.decode("ok");
      expect(rejRes).toEqual({
        ok: false,
        issues: [{ code: "custom", path: [], message: "downstream failed" }],
      });

      // Interleaved concurrent requests resolved out of order stay isolated (deterministic, no timers)
      const deferred = new Map<number, () => void>();
      const started: number[] = [];
      let notifyAllStarted: (() => void) | undefined;
      const allStarted = new Promise<void>((resolve) => {
        notifyAllStarted = resolve;
      });
      const Delayed = asyncSchema(s.int()).refine(
        async (n) => {
          started.push(n);
          if (started.length === 3) notifyAllStarted?.();
          await new Promise<void>((resolve) => {
            deferred.set(n, resolve);
          });
          return n % 2 === 0;
        },
        { message: "must be even", path: ["n"] },
      );
      const p1 = Delayed.decode(1);
      const p2 = Delayed.decode(2);
      const p3 = Delayed.decode(3);
      await allStarted;
      // Resolve in reverse order (3 -> 2 -> 1) deterministically
      expect(started).toEqual([1, 2, 3]);
      deferred.get(3)!();
      deferred.get(2)!();
      deferred.get(1)!();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toEqual({
        ok: false,
        issues: [{ code: "custom", path: ["n"], message: "must be even" }],
      });
      expect(r2).toEqual({ ok: true, value: 2 });
      expect(r3).toEqual({
        ok: false,
        issues: [{ code: "custom", path: ["n"], message: "must be even" }],
      });
    } finally {
      await cleanup();
    }
  });

  test("Category 8: containers & combinators (tuple, xor 0/1/2+, catch encode/factory, default falsy, never/unknown/nullish/subclass)", async () => {
    class BaseErr {
      readonly tag = "base";
    }
    class SubErr extends BaseErr {
      readonly sub = true;
    }

    const EmptyTuple = s.tuple([]);
    const RestTuple = s.tuple([s.string()], s.codec.intString());
    const XorOverlap = s.xor([s.object({ a: s.int() }), s.object({ b: s.int() })]);
    const CatchArr = s.array(s.int()).catch(() => [99]);
    const DefaultFalsy = s.object({
      str: s.string().default("fallback"),
      num: s.int().default(42),
      flag: s.boolean().default(true),
      nullable: s.string().nullable().default("fallback"),
    });
    const NeverSch = s.never();
    const UnknownSch = s.unknown();
    const NullishSch = s.int().nullish();
    const InstSch = s.instanceOf(BaseErr);
    const JsonSch = s.json();
    const JsonStrCodec = s.codec.jsonString();
    const JsonAndRecord = s.object({ j: s.json(), r: s.record(s.string(), s.json()) });

    const schemas: Record<string, ExecSchema> = {
      EmptyTuple,
      RestTuple,
      XorOverlap,
      CatchArr,
      DefaultFalsy,
      NeverSch,
      UnknownSch,
      NullishSch,
      InstSch,
      JsonSch,
      JsonStrCodec,
      JsonAndRecord,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      // Empty tuple & tuple with rest + exact failing index paths
      expect(EmptyTuple.decode([])).toEqual({ ok: true, value: [] });
      expect(EmptyTuple.decode([1]).ok).toBe(false);
      expect((mod.decodeEmptyTuple as (v: unknown) => Result<unknown>)([1]).ok).toBe(false);

      expect(RestTuple.decode(["head", "1", "2"])).toEqual({ ok: true, value: ["head", 1, 2] });
      expect((mod.decodeRestTuple as (v: unknown) => Result<unknown>)(["head", "1", "2"])).toEqual({
        ok: true,
        value: ["head", 1, 2],
      });
      const badRest = RestTuple.decode(["head", "1", "x"]);
      expect(badRest.ok).toBe(false);
      if (!badRest.ok) expect(badRest.issues[0]?.path).toEqual([2]);
      expect((mod.decodeRestTuple as (v: unknown) => Result<unknown>)(["head", "1", "x"])).toEqual(
        badRest,
      );

      // xor: 0 matches fails, 1 match succeeds, 2+ matches fails
      expect(XorOverlap.decode({}).ok).toBe(false);
      expect((mod.decodeXorOverlap as (v: unknown) => Result<unknown>)({}).ok).toBe(false);
      expect(XorOverlap.decode({ a: 1 })).toEqual({ ok: true, value: { a: 1 } });
      expect(XorOverlap.decode({ a: 1, b: 2 }).ok).toBe(false);
      expect((mod.decodeXorOverlap as (v: unknown) => Result<unknown>)({ a: 1, b: 2 }).ok).toBe(
        false,
      );

      // catch factory returns fresh array per call, AND encode MUST NOT swallow invalid domain values
      const c1 = CatchArr.decode("bad");
      const c2 = (mod.decodeCatchArr as (v: unknown) => Result<number[]>)("bad");
      expect(c1).toEqual({ ok: true, value: [99] });
      expect(c2).toEqual({ ok: true, value: [99] });
      if (c1.ok && c2.ok) expect(c1.value).not.toBe(c2.value);
      expect(CatchArr.encode("not-an-array" as never).ok).toBe(false);
      expect((mod.encodeCatchArr as (v: unknown) => Result<unknown>)("not-an-array").ok).toBe(
        false,
      );

      // default MUST NOT trigger on falsy values ("", 0, false, null)
      const falsyInput = { str: "", num: 0, flag: false, nullable: null };
      expect(DefaultFalsy.decode(falsyInput)).toEqual({ ok: true, value: falsyInput });
      expect((mod.decodeDefaultFalsy as (v: unknown) => Result<unknown>)(falsyInput)).toEqual({
        ok: true,
        value: falsyInput,
      });

      // never / unknown / nullish / instanceOf subclass / json
      for (const v of [undefined, null, 0, "", {}, []]) {
        expect(NeverSch.is(v)).toBe(false);
        expect((mod.isNeverSch as (x: unknown) => boolean)(v)).toBe(false);
        expect(UnknownSch.is(v)).toBe(true);
        expect((mod.isUnknownSch as (x: unknown) => boolean)(v)).toBe(true);
      }
      expect(NullishSch.is(null)).toBe(true);
      expect(NullishSch.is(undefined)).toBe(true);
      expect(NullishSch.is(5)).toBe(true);
      expect(NullishSch.is("5")).toBe(false);

      const sub = new SubErr();
      expect(InstSch.is(sub)).toBe(true);
      expect((mod.isInstSch as (v: unknown) => boolean)(sub)).toBe(true);
      expect(InstSch.is({ tag: "base" })).toBe(false);

      // s.json accepts plain & null-prototype objects, rejects non-JSON primitives, functions & non-plain class instances
      const nullProtoJson = Object.assign(Object.create(null) as Record<string, unknown>, {
        ok: true,
      });
      expect(JsonSch.is({ a: [1, true, null, "x", { b: 2 }], c: nullProtoJson })).toBe(true);
      expect(
        (mod.isJsonSch as (v: unknown) => boolean)({
          a: [1, true, null, "x", { b: 2 }],
          c: nullProtoJson,
        }),
      ).toBe(true);
      for (const badJson of [
        { a: undefined },
        { a: Number.NaN },
        { a: Number.POSITIVE_INFINITY },
        { a: 1n },
        { a: () => 1 },
        { a: new Date() },
        new Date(),
        new Map([["k", 1]]),
        new Set([1]),
        /abc/,
        new Uint8Array([1, 2]),
        new Blob(["x"]),
        new File(["x"], "a.txt"),
        Object.create({ inherited: 1 }),
        [Symbol("x")],
      ]) {
        expect(JsonSch.is(badJson)).toBe(false);
        expect((mod.isJsonSch as (v: unknown) => boolean)(badJson)).toBe(false);
        expect(JsonSch.decode(badJson).ok).toBe(false);
        expect((mod.decodeJsonSch as (v: unknown) => Result<unknown>)(badJson).ok).toBe(false);
      }
      // s.codec.jsonString() rejects non-plain objects on encode in BOTH Ref and AOT
      expect(JsonStrCodec.encode(new Date() as never).ok).toBe(false);
      expect((mod.encodeJsonStrCodec as (v: unknown) => Result<unknown>)(new Date()).ok).toBe(
        false,
      );
      expect(JsonStrCodec.encode({ a: 1 })).toEqual({ ok: true, value: '{"a":1}' });
      expect((mod.encodeJsonStrCodec as (v: unknown) => Result<unknown>)({ a: 1 })).toEqual({
        ok: true,
        value: '{"a":1}',
      });

      // AOT CSE keeps plain-object s.json() records distinct from unrestricted s.record()
      const mixedOk = { j: { a: 1 }, r: new Date() };
      const mixedBad = { j: new Date(), r: { a: 1 } };
      expect(JsonAndRecord.is(mixedOk)).toBe(true);
      expect((mod.isJsonAndRecord as (v: unknown) => boolean)(mixedOk)).toBe(true);
      expect(JsonAndRecord.decode(mixedOk)).toEqual({ ok: true, value: { j: { a: 1 }, r: {} } });
      expect((mod.decodeJsonAndRecord as (v: unknown) => Result<unknown>)(mixedOk)).toEqual({
        ok: true,
        value: { j: { a: 1 }, r: {} },
      });
      expect(JsonAndRecord.is(mixedBad)).toBe(false);
      expect((mod.isJsonAndRecord as (v: unknown) => boolean)(mixedBad)).toBe(false);
      expect(JsonAndRecord.decode(mixedBad).ok).toBe(false);
      expect((mod.decodeJsonAndRecord as (v: unknown) => Result<unknown>)(mixedBad).ok).toBe(false);

      // Single Object.getPrototypeOf evaluation per check across Ref and AOT (Proxy safety)
      let protoReads = 0;
      const countedNullProto = new Proxy(Object.create(null) as Record<string, unknown>, {
        getPrototypeOf() {
          protoReads++;
          return null;
        },
      });
      for (const run of [
        () => expect(JsonSch.is(countedNullProto)).toBe(true),
        () => expect((mod.isJsonSch as (v: unknown) => boolean)(countedNullProto)).toBe(true),
        () => expect(JsonSch.decode(countedNullProto).ok).toBe(true),
        () =>
          expect((mod.decodeJsonSch as (v: unknown) => Result<unknown>)(countedNullProto).ok).toBe(
            true,
          ),
        () => expect(JsonSch.encode(countedNullProto as never).ok).toBe(true),
        () =>
          expect((mod.encodeJsonSch as (v: unknown) => Result<unknown>)(countedNullProto).ok).toBe(
            true,
          ),
      ]) {
        protoReads = 0;
        run();
        expect(protoReads).toBe(1);
      }
    } finally {
      await cleanup();
    }
  });

  test("Category 9: all 14 IssueCode default messages, formatPath escaping, error formatters & ValidationError", () => {
    const samples: readonly [Issue, string][] = [
      [
        { path: [], code: "invalid_type", expected: "string", received: "number" },
        "must be string (received number)",
      ],
      [{ path: [], code: "invalid_literal", expected: '"ok"' }, 'must equal "ok"'],
      [{ path: [], code: "invalid_enum", expected: '"a" | "b"' }, 'must be one of "a" | "b"'],
      [{ path: [], code: "too_small", expected: ">= 1 items" }, "must contain at least 1 item"],
      [{ path: [], code: "too_small", expected: "> 0" }, "must be greater than 0"],
      [
        { path: [], code: "too_big", expected: "<= 5 characters" },
        "must contain at most 5 characters",
      ],
      [{ path: [], code: "too_big", expected: "< 10" }, "must be less than 10"],
      [{ path: [], code: "too_big", expected: "== 3 items" }, "must contain exactly 3 items"],
      [{ path: [], code: "invalid_string", expected: "startsWith(pre_)" }, "must start with pre_"],
      [{ path: [], code: "invalid_string", expected: "endsWith(_suf)" }, "must end with _suf"],
      [{ path: [], code: "invalid_string", expected: "includes(mid)" }, "must include mid"],
      [{ path: [], code: "invalid_number", expected: "safe_integer" }, "must be a safe integer"],
      [{ path: [], code: "invalid_number", expected: "finite" }, "must be finite"],
      [{ path: [], code: "not_multiple_of", expected: "multiple of 5" }, "must be a multiple of 5"],
      [{ path: [], code: "not_unique" }, "must contain unique items"],
      [{ path: [], code: "unrecognized_key" }, "is not allowed"],
      [{ path: [], code: "missing_key" }, "is required"],
      [{ path: [], code: "invalid_union" }, "does not match any allowed option"],
      [{ path: [], code: "custom" }, "is invalid"],
      [{ path: [], code: "not_encodable" }, "cannot be encoded"],
    ];

    for (const [issue, expected] of samples) {
      expect(formatIssue(issue)).toBe(expected);
    }

    // formatPath special characters and numeric vs string keys
    expect(formatPath([])).toBe("");
    expect(formatPath(["a", "b"])).toBe("a.b");
    expect(formatPath(["a.b"])).toBe('["a.b"]');
    expect(formatPath(['a"b', "c\\d", "e f", "", "0", 0, "键"])).toBe(
      '["a\\"b"]["c\\\\d"]["e f"][""]["0"][0]["键"]',
    );

    // Empty, single-root, multi-error formatting
    expect(formatIssues([])).toEqual([]);
    expect(summarizeIssues([])).toBe("");
    expect(flattenIssues([])).toEqual({
      formErrors: [],
      fieldErrors: Object.create(null) as Record<string, string[]>,
    });
    expect(treeifyIssues([])).toEqual({ errors: [] });

    const singleRoot: Issue[] = [
      { path: [], code: "invalid_type", expected: "object", received: "null" },
    ];
    expect(summarizeIssues(singleRoot)).toBe("must be object (received null)");

    const mixed: Issue[] = [
      { path: [], code: "custom", message: "root err" },
      { path: ["items", 0, "qty"], code: "too_small", expected: ">= 1" },
      { path: ["items", 0, "qty"], code: "not_multiple_of", expected: "multiple of 2" },
    ];
    expect(flattenIssues(mixed)).toEqual({
      formErrors: ["root err"],
      fieldErrors: Object.assign(Object.create(null) as Record<string, string[]>, {
        "items[0].qty": ["must be at least 1", "must be a multiple of 2"],
      }),
    });

    const err = new ValidationError(mixed);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ValidationError");
    expect(err.issues).toBe(mixed);
    expect(err.message).toBe(
      "root err\nitems[0].qty must be at least 1\nitems[0].qty must be a multiple of 2",
    );
  });

  test("Category 10: analyzeSchema unsatisfiability matrix, full toJsonSchema projections & auditSchema findings", () => {
    const unsatisfiables: readonly AnySchema[] = [
      s.string({ min: 5, max: 2 }),
      s.string({ min: -1 }),
      s.number({ min: 5, max: 2 }),
      s.number({ exclusiveMin: 2, max: 2 }),
      s.number({ min: 2, exclusiveMax: 2 }),
      s.number({ exclusiveMin: 2, exclusiveMax: 2 }),
      s.int({ exclusiveMin: 1, exclusiveMax: 2 }), // no integer strictly between 1 and 2
      s.number({ multipleOf: 0 }),
      s.number({ multipleOf: -2 }),
      s.bigint({ min: 10n, max: 5n }),
      s.date({ min: new Date("2026-02-01"), max: new Date("2026-01-01") }),
      s.object({}, { minProps: 3, maxProps: 1 }),
      s.object({}, { minProps: -1 }),
      s.array(s.int(), { min: 4, max: 2 }),
      s.array(s.int(), { max: -1 }),
      s.record(s.string(), s.int(), { minProps: 3, maxProps: 1 }),
      s.map(s.string(), s.int(), { min: 3, max: 1 }),
      s.set(s.int(), { min: 3, max: 1 }),
    ];
    for (const bad of unsatisfiables) {
      expect(() => analyzeSchema(bad)).toThrow(SchemaCompileError);
    }

    // Duplicate literal in union emits compiler warning
    const dupUnion = analyzeSchema(s.union([s.literal("x"), s.literal("x")]));
    expect(dupUnion.warnings.length).toBeGreaterThan(0);

    // Full toJsonSchema projections across all node kinds & metadata
    const Rich = s
      .object({
        neverField: s.never(),
        big: s.bigint({ min: 0n, max: 10n }),
        dt: s.date(),
        sym: s.symbol(),
        bigLit: s.literal(7n),
        defStatic: s.int().default(1),
        defFactory: s.array(s.int()).default(() => []),
        tupFixed: s.tuple([s.string(), s.int()]),
        tupRest: s.tuple([s.string()], s.boolean()),
        recConstrained: s.record(s.string({ min: 2 }), s.int(), { minProps: 1, maxProps: 5 }),
        choice: s.xor([s.string(), s.int()]),
        cond: s.when(s.string(), { then: s.string({ min: 1 }), else: s.int() }),
      })
      .meta({ title: "Rich", description: "Full projection", examples: [{}], deprecated: true });

    const js = toJsonSchema(Rich);
    const props = js.properties as Record<string, Record<string, unknown>>;
    expect(js.title).toBe("Rich");
    expect(js.description).toBe("Full projection");
    expect(js.deprecated).toBe(true);
    expect(props.neverField).toEqual({ not: {} });
    expect(props.big).toEqual({ type: "integer", minimum: 0, maximum: 10 });
    expect(props.dt).toEqual({ type: "string", format: "date-time" });
    expect(props.sym).toEqual({});
    expect(props.bigLit).toEqual({ const: 7 });
    expect(props.defStatic?.default).toBe(1);
    expect(props.defFactory?.default).toBeUndefined();
    expect(props.tupFixed?.items).toBe(false);
    expect(props.tupRest?.items).toEqual({ type: "boolean" });
    expect(props.recConstrained?.propertyNames).toEqual({ type: "string", minLength: 2 });
    expect(Array.isArray(props.choice?.oneOf)).toBe(true);
    expect(props.cond?.if).toEqual({ type: "string" });
    expect(props.cond?.then).toEqual({ type: "string", minLength: 1 });
    expect(props.cond?.else).toEqual({ type: "integer" });

    // auditSchema warnings across requireExplicitExtraKeys & llm checks
    const Audited = s.object({
      id: s.bigint(),
      at: s.date(),
      raw: s.string().trim(),
    });
    const report = auditSchema(Audited, { llm: true, requireExplicitExtraKeys: true });
    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("implicit_strip")).toBe(true);
    expect(codes.has("llm_unsupported_type")).toBe(true);
    expect(codes.has("llm_missing_description")).toBe(true);

    // auditSchema & diffSchemas keep plain-object s.json() records distinct from unrestricted s.record()
    const mixedAudit = auditSchema(s.union([s.json(), s.record(s.string(), s.json())]));
    expect(mixedAudit.findings.some((f) => f.code === "dead_union_branch")).toBe(false);

    const LooseJson = s.recursive<unknown>(
      (self) =>
        s.union([
          s.string(),
          s.number({ finite: true }),
          s.boolean(),
          s.null(),
          s.array(self),
          s.record(s.string(), self),
        ]),
      "JsonValue",
    );
    const narrowed = diffSchemas(LooseJson, s.json());
    expect(narrowed.breaking.length).toBeGreaterThan(0);
    const widened = diffSchemas(s.json(), LooseJson);
    expect(widened.breaking.length).toBe(0);
    expect(widened.safe.length).toBeGreaterThan(0);
  });
});
