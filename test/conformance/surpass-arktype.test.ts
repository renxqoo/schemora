import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeSchema, emitSchemaModule, SchemaCompileError } from "../../src/compiler/index.ts";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { schemoraVitePlugin } from "../../src/driver/unplugin.ts";
import { formatPath, s, summarizeIssues, type AnySchema, type Schema } from "../../src/index.ts";
import { refDecode, refIs } from "../../src/ref/index.ts";
import * as ProdAOT from "../fixtures/production.gen.ts";
import {
  BoundedPropsSchema,
  BoundedRecordSchema,
  CatchReadonlyBrandSchema,
  ChecksPipelineSchema,
  CollectionsAndClassSchema,
  CustomBox,
  IntersectionObjectSchema,
  IntersectionScalarSchema,
  NestedEncodeErrorSchema,
} from "../fixtures/production.schema.ts";

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Surpass-ArkType Milestones: Zero-Split DX, Static Analysis, CSE DAG & 10k Adversarial Fuzz", () => {
  test("zero-config s.compile(...) + ergonomic shorthands + Standard Schema v1 work out of the box", () => {
    const Event = s.compile(
      s.discriminatedUnion("kind", [
        s.object({
          kind: s.literal("signup"),
          id: s.uuid(),
          email: s.email(),
          ip: s.ipv4(),
          ip6: s.ipv6().optional(),
          ulid: s.ulid(),
          token: s.base64(),
          date: s.isoDate(),
          ts: s.isoDateTime(),
          slug: s.asciiId({ min: 2, max: 32 }),
          name: s.nonEmpty(),
          age: s.positiveInt(),
          score: s.nonNegativeInt(),
          safe: s.safeInt(),
          site: s.url(),
        }),
        s.object({
          kind: s.literal("logout"),
          id: s.uuid(),
          reason: s.int({ min: 0, max: 10 }),
        }),
      ]),
    );

    const validSignup = {
      kind: "signup" as const,
      id: "550e8400-e29b-41d4-a716-446655440000",
      email: "dev@example.com",
      ip: "10.0.0.1",
      ip6: "::1",
      ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      token: "SGVsbG8=",
      date: "2026-12-26",
      ts: "2026-12-26T12:00:00.000Z",
      slug: "user_01",
      name: "Ada",
      age: 30,
      score: 0,
      safe: 9007199254740991,
      site: "https://example.com/profile",
    };

    expect(Event.is(validSignup)).toBe(true);
    const dec = Event.decode(validSignup);
    expect(dec.ok).toBe(true);
    expect(Event.parse(validSignup)).toEqual(validSignup);
    expect(Event.encode(validSignup).ok).toBe(true);
    expect(JSON.parse(Event.stringify(validSignup))).toEqual(validSignup);

    // Direct Standard Schema v1 interop
    expect(Event["~standard"].version).toBe(1);
    expect(Event["~standard"].vendor).toBe("schemora");
    const stdOk = Event["~standard"].validate(validSignup);
    expect(stdOk.issues).toBeUndefined();
    if (stdOk.issues === undefined) {
      expect(stdOk.value).toEqual(validSignup);
    }

    const stdBad = Event["~standard"].validate({ kind: "logout", id: "bad", reason: 99 });
    expect(stdBad.issues?.length).toBeGreaterThan(0);

    // s.discriminatedUnion validates discriminator shape at definition time
    expect(() =>
      s.discriminatedUnion("kind", [s.object({ kind: s.literal("a") }), s.object({ id: s.int() })]),
    ).toThrow(/discriminatedUnion/);
  });

  test("in-file zero-split s.compile(...) AOT transform: tree-shakes ref interpreter, never runs side effects, handles closures & dynamic fallback", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-infile-"));
    try {
      const corePath = path.resolve("src/index.ts");
      const runtimePath = path.resolve("src/runtime/index.ts");

      // 1. Pure single-file app with helper schema + local closure + codec + dynamic fallback + side-effect trap
      const appFile = path.join(tmpDir, "app.ts");
      const appSource = `
import { s } from ${JSON.stringify(corePath)};

(globalThis as Record<string, unknown>).__SCHEMORA_SIDE_EFFECT_TRAP__ = true;

const Item = s.object({ sku: s.nonEmpty(), qty: s.positiveInt() });

export const Order = s.compile(
  s.object({
    id: s.uuid(),
    items: s.array(Item, { min: 1 }),
  }),
);

const isEven = (n: number): boolean => n % 2 === 0;
export const EvenEvent = s.compile(
  s.object({
    at: s.codec.isoDateTime(),
    count: s.int().refine(isEven, { id: "even", message: "must be even" }),
  }),
);

export function makeMin(min: number) {
  return s.compile(s.number({ min }));
}
`;
      await fsp.writeFile(appFile, appSource, "utf8");

      // Verify side-effect trap NEVER runs during build-time transform
      const trapHolder = globalThis as Record<string, unknown>;
      delete trapHolder.__SCHEMORA_SIDE_EFFECT_TRAP__;

      const transformed = await transformInFileCompile(appSource, appFile, {
        coreImport: corePath,
        runtimeImport: runtimePath,
        targetEngine: "bun",
      });
      expect(trapHolder.__SCHEMORA_SIDE_EFFECT_TRAP__).toBeUndefined();
      expect(transformed).not.toBeNull();
      expect(transformed!.compiledCount).toBe(2); // Order + EvenEvent compiled; dynamic makeMin kept as fallback!
      expect(transformed!.code).toContain("__schemora_Order_is_root");
      expect(transformed!.code).toContain("__schemora_EvenEvent_bindDeps");
      expect(transformed!.code).toContain("return s.compile(s.number({ min }))");
      expect(transformed!.code).not.toContain("new Function");
      expect(transformed!.code).not.toMatch(/\beval\s*\(/);

      // Verify Vite/Rollup plugin `transform` hook works identically
      const vitePlugin = schemoraVitePlugin({
        coreImport: corePath,
        runtimeImport: runtimePath,
      });
      const viteRes = await vitePlugin.transform?.call({}, appSource, appFile);
      expect(viteRes).not.toBeNull();
      expect(viteRes?.code).toContain("__schemora_Order_decode_root");

      // 2. Real Bun.build end-to-end with `schemoraBunPlugin({ transformInFile: true })`
      const outDir = path.join(tmpDir, "out");
      const built = await Bun.build({
        entrypoints: [appFile],
        outdir: outDir,
        target: "bun",
        plugins: [
          schemoraBunPlugin({
            coreImport: corePath,
            runtimeImport: runtimePath,
            transformInFile: true,
          }),
        ],
      });
      expect(built.success).toBe(true);
      const bundlePath = path.join(outDir, "app.js");
      const bundleCode = await fsp.readFile(bundlePath, "utf8");
      expect(bundleCode).not.toContain("new Function");
      expect(bundleCode).not.toMatch(/\beval\s*\(/);

      const loaded = (await import(bundlePath)) as {
        Order: {
          is: (v: unknown) => boolean;
          decode: (v: unknown) => { ok: boolean; value?: unknown };
          stringify: (v: unknown) => string;
          "~standard": { validate: (v: unknown) => { value?: unknown; issues?: unknown[] } };
        };
        EvenEvent: {
          decode: (v: unknown) => { ok: boolean; value?: { at: Date; count: number } };
          encode: (v: { at: Date; count: number }) => { ok: boolean; value?: unknown };
        };
        makeMin: (min: number) => { decode: (v: unknown) => { ok: boolean } };
      };

      const sampleOrder = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        items: [{ sku: "A1", qty: 2 }],
      };
      expect(loaded.Order.is(sampleOrder)).toBe(true);
      expect(loaded.Order.decode(sampleOrder).ok).toBe(true);
      expect(loaded.Order.decode({ id: "bad", items: [] }).ok).toBe(false);
      expect(JSON.parse(loaded.Order.stringify(sampleOrder))).toEqual(sampleOrder);
      expect(loaded.Order["~standard"].validate(sampleOrder).value).toEqual(sampleOrder);

      const evOk = loaded.EvenEvent.decode({ at: "2026-12-26T10:00:00.000Z", count: 4 });
      expect(evOk.ok).toBe(true);
      expect(evOk.value?.at).toBeInstanceOf(Date);
      expect(loaded.EvenEvent.decode({ at: "2026-12-26T10:00:00.000Z", count: 3 }).ok).toBe(false);
      expect(
        loaded.EvenEvent.encode({ at: new Date("2026-12-26T10:00:00.000Z"), count: 4 }).ok,
      ).toBe(true);

      // Dynamic fallback still works
      const min10 = loaded.makeMin(10);
      expect(min10.decode(12).ok).toBe(true);
      expect(min10.decode(5).ok).toBe(false);

      // 3. Tree-shaking proof: pure in-file s.compile(...) minified bundle must be tiny (< 10 KB) with zero ref interpreter!
      const pureFile = path.join(tmpDir, "pure.ts");
      await fsp.writeFile(
        pureFile,
        `import { s } from ${JSON.stringify(corePath)};
export const PureOrder = s.compile(s.object({ id: s.uuid(), amount: s.int({ min: 0 }) }));
`,
        "utf8",
      );
      const pureOut = path.join(tmpDir, "pure-out");
      const pureBuild = await Bun.build({
        entrypoints: [pureFile],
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
      expect(pureBuild.success).toBe(true);
      const pureBundle = await fsp.readFile(path.join(pureOut, "pure.js"), "utf8");
      expect(pureBundle.length).toBeLessThan(10_000);
      expect(pureBundle).not.toContain("refDecode");
      expect(pureBundle).not.toContain("new Function");
      delete trapHolder.__SCHEMORA_SIDE_EFFECT_TRAP__;
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("static compile-time diagnostics: rejects unguarded infinite recursion and flags dead union branches", () => {
    // 1. Direct infinite recursion
    const InfDirect: Schema<unknown> = s.recursive((self) => self, "InfDirect");
    expect(() => analyzeSchema(InfDirect)).toThrow(SchemaCompileError);

    // 2. Object with non-nullable required self-reference
    const InfObj: Schema<unknown> = s.recursive(
      (self) => s.object({ id: s.int(), next: self }),
      "InfObj",
    );
    expect(() => analyzeSchema(InfObj)).toThrow(SchemaCompileError);

    // 3. Array with min >= 1 recursive self-reference
    const InfArr: Schema<unknown> = s.recursive(
      (self) => s.object({ children: s.array(self, { min: 1 }) }),
      "InfArr",
    );
    expect(() => analyzeSchema(InfArr)).toThrow(SchemaCompileError);

    // 4. Terminating recursive schemas (min: 0 array, nullable, union exit) pass cleanly!
    const SafeTree: Schema<unknown> = s.recursive(
      (self) => s.object({ children: s.array(self) }),
      "SafeTree",
    );
    expect(() => analyzeSchema(SafeTree)).not.toThrow();

    // 5. Dead / shadowed union branch warnings
    const shadowedStr = analyzeSchema(s.union([s.string(), s.literal("abc")]));
    expect(shadowedStr.warnings.some((w) => w.code === "dead_union_branch")).toBe(true);

    const shadowedUnk = analyzeSchema(s.union([s.unknown(), s.int()]));
    expect(shadowedUnk.warnings.some((w) => w.code === "dead_union_branch")).toBe(true);

    const shadowedEnum = analyzeSchema(s.union([s.enum(["a", "b"]), s.literal("a")]));
    expect(shadowedEnum.warnings.some((w) => w.code === "dead_union_branch")).toBe(true);

    const dupLit = analyzeSchema(s.union([s.literal("x"), s.literal("x"), s.literal("y")]));
    expect(dupLit.warnings.some((w) => w.code === "dead_union_branch")).toBe(true);
  });

  test("500-field enterprise shared-DAG schema: CSE prevents code bloat and AOT === Ref", async () => {
    // Shared sub-schemas reused 40 times across a 500+ field enterprise payload!
    const Address = s.object({
      country: s.string({ length: 2 }),
      city: s.nonEmpty(),
      zip: s.string({ min: 3, max: 16 }),
      street: s.nonEmpty(),
    });
    const Money = s.object({
      currency: s.enum(["USD", "EUR", "JPY", "CNY"]),
      cents: s.int({ min: 0 }),
    });
    const AuditMeta = s.object({
      createdBy: s.uuid(),
      updatedAt: s.isoDateTime(),
      ip: s.ipv4(),
      rev: s.nonNegativeInt(),
    });

    const shape: Record<string, AnySchema> = {};
    for (let i = 0; i < 40; i++) {
      shape[`addr_${i}`] = Address; // 4 fields x 40 = 160
      shape[`money_${i}`] = Money; // 2 fields x 40 = 80
      shape[`audit_${i}`] = AuditMeta; // 4 fields x 40 = 160
      shape[`flag_${i}`] = s.boolean(); // 40
      shape[`note_${i}`] = s.nonEmpty(); // 40
      shape[`rank_${i}`] = s.int({ min: 0, max: 1000 }); // 40 -> total = 520 fields!
    }
    const Enterprise520 = s.object(shape);

    const emitted = emitSchemaModule(Enterprise520, {
      name: "Enterprise520",
      runtimeImport: path.resolve("src/runtime/index.ts"),
      targetEngine: "v8",
      tsTypes: false,
    });

    // CSE proof: Address/Money/AuditMeta helpers are deduplicated rather than expanded 40x!
    expect(emitted.code).not.toContain("new Function");
    expect(emitted.code).not.toMatch(/\beval\s*\(/);
    // Without CSE, 40 * 3 objects * 5 passes (is/dec/cold/enc/coldEnc/str) would be ~600+ KB; with CSE it stays compact!
    expect(emitted.code.length).toBeLessThan(120_000);

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-dag500-"));
    try {
      const outPath = path.join(tmpDir, "dag500.mjs");
      await fsp.writeFile(outPath, emitted.code, "utf8");
      const mod = (await import(outPath)) as {
        isEnterprise520: (v: unknown) => boolean;
        decodeEnterprise520: (v: unknown) => {
          ok: boolean;
          issues?: { path: (string | number)[] }[];
        };
      };

      const validPayload: Record<string, unknown> = {};
      for (let i = 0; i < 40; i++) {
        validPayload[`addr_${i}`] = {
          country: "US",
          city: "SF",
          zip: "94107",
          street: `${i} Main`,
        };
        validPayload[`money_${i}`] = { currency: "USD", cents: i * 100 };
        validPayload[`audit_${i}`] = {
          createdBy: "550e8400-e29b-41d4-a716-446655440000",
          updatedAt: "2026-12-26T12:00:00.000Z",
          ip: "127.0.0.1",
          rev: i,
        };
        validPayload[`flag_${i}`] = i % 2 === 0;
        validPayload[`note_${i}`] = `section-${i}`;
        validPayload[`rank_${i}`] = i;
      }

      expect(refIs(Enterprise520, validPayload)).toBe(true);
      expect(mod.isEnterprise520(validPayload)).toBe(true);
      expect(mod.decodeEnterprise520(validPayload).ok).toBe(true);

      // Corrupt field #39 deep inside a shared sub-schema
      const corrupted = {
        ...validPayload,
        audit_39: {
          createdBy: "550e8400-e29b-41d4-a716-446655440000",
          updatedAt: "2026-12-26T12:00:00.000Z",
          ip: "999.0.0.1",
          rev: 39,
        },
      };
      expect(refIs(Enterprise520, corrupted)).toBe(false);
      expect(mod.isEnterprise520(corrupted)).toBe(false);
      const decBad = mod.decodeEnterprise520(corrupted);
      expect(decBad.ok).toBe(false);
      expect(decBad.issues?.[0]?.path).toEqual(["audit_39", "ip"]);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("10,000 adversarial differential fuzz inputs + hostile JS objects (throwing getters, Proxies, sparse arrays): AOT === Ref", () => {
    const rand = makePrng(0x20261226);

    const atoms = (): unknown[] => [
      null,
      undefined,
      true,
      false,
      0,
      -0,
      1,
      -1,
      42,
      3.14,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2147483648,
      -2147483649,
      "",
      "   ",
      "usr_admin_v1",
      "usr_superadmin_v1",
      "usr_bad_v2",
      "  APP-Core-PROD  ",
      "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "01ARZ3NDEKTSV4RRFFQ69G5FAO",
      "550e8400-e29b-41d4-a716-446655440000",
      "2026-06-15T12:30:00.000Z",
      "192.168.1.42",
      "256.1.1.1",
      "2001:db8::1",
      "2001:db8:::1",
      "SGVsbG8=",
      "not!base64",
      "admin",
      "user",
      "other",
      new Date("2026-06-15T12:30:00.000Z"),
      new Date("invalid"),
      new Uint8Array([1, 2]),
      new Int8Array([1, 2]),
      new CustomBox("ok"),
      new Set(["a", "b"]),
      new Set(),
      new Set([1]),
      new Map([["k", 1]]),
      new Map([["", -1]]),
      new Map(),
      {},
      [],
      Object.create(null),
    ];

    const pool = atoms();
    const pick = (): unknown => pool[Math.floor(rand() * pool.length)];

    function genVal(depth: number): unknown {
      const r = rand();
      if (depth >= 2 || r < 0.55) return pick();
      if (r < 0.72) {
        const len = Math.floor(rand() * 4);
        const arr = new Array<unknown>(len);
        for (let i = 0; i < len; i++) arr[i] = genVal(depth + 1);
        return arr;
      }
      const keys = [
        "id",
        "createdAt",
        "ip",
        "ipv6",
        "tags",
        "scores",
        "payload",
        "box",
        "userId",
        "role",
        "retries",
        "token",
        "a",
        "b",
        "c",
        "slug",
        "count",
        "flags",
        "delta",
        "cap",
        "upper",
        "orderId",
        "meta",
        "items",
        "ledgerId",
        "sku",
        "unitPrice",
        "__proto__",
        "constructor",
        "extra",
      ];
      const obj: Record<string, unknown> =
        rand() < 0.15 ? (Object.create(null) as Record<string, unknown>) : {};
      const n = Math.floor(rand() * 7);
      for (let i = 0; i < n; i++) {
        const k = keys[Math.floor(rand() * keys.length)]!;
        const v = genVal(depth + 1);
        Object.defineProperty(obj, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return obj;
    }

    const targets: {
      name: string;
      schema: AnySchema;
      aotIs: (v: unknown) => boolean;
      aotDec: (v: unknown) => { ok: boolean; value?: unknown };
    }[] = [
      {
        name: "IntersectionObject",
        schema: IntersectionObjectSchema,
        aotIs: ProdAOT.isIntersectionObject,
        aotDec: ProdAOT.decodeIntersectionObject,
      },
      {
        name: "IntersectionScalar",
        schema: IntersectionScalarSchema,
        aotIs: ProdAOT.isIntersectionScalar,
        aotDec: ProdAOT.decodeIntersectionScalar,
      },
      {
        name: "CollectionsAndClass",
        schema: CollectionsAndClassSchema,
        aotIs: ProdAOT.isCollectionsAndClass,
        aotDec: ProdAOT.decodeCollectionsAndClass,
      },
      {
        name: "CatchReadonlyBrand",
        schema: CatchReadonlyBrandSchema,
        aotIs: ProdAOT.isCatchReadonlyBrand,
        aotDec: ProdAOT.decodeCatchReadonlyBrand,
      },
      {
        name: "BoundedProps",
        schema: BoundedPropsSchema,
        aotIs: ProdAOT.isBoundedProps,
        aotDec: ProdAOT.decodeBoundedProps,
      },
      {
        name: "BoundedRecord",
        schema: BoundedRecordSchema,
        aotIs: ProdAOT.isBoundedRecord,
        aotDec: ProdAOT.decodeBoundedRecord,
      },
      {
        name: "ChecksPipeline",
        schema: ChecksPipelineSchema,
        aotIs: ProdAOT.isChecksPipeline,
        aotDec: ProdAOT.decodeChecksPipeline,
      },
      {
        name: "NestedEncodeError",
        schema: NestedEncodeErrorSchema,
        aotIs: ProdAOT.isNestedEncodeError,
        aotDec: ProdAOT.decodeNestedEncodeError,
      },
    ];

    let totalChecked = 0;
    const mismatches: string[] = [];

    for (const t of targets) {
      for (let i = 0; i < 1250; i++) {
        totalChecked++;
        const v = genVal(0);
        const rIs = refIs(t.schema, v);
        const aIs = t.aotIs(v);
        if (rIs !== aIs) {
          mismatches.push(`[${t.name}#${i}] is mismatch: ref=${rIs} aot=${aIs}`);
          break;
        }
        const rDec = refDecode(t.schema, v);
        const aDec = t.aotDec(v);
        if (rDec.ok !== aDec.ok) {
          mismatches.push(`[${t.name}#${i}] decode.ok mismatch: ref=${rDec.ok} aot=${aDec.ok}`);
          break;
        }
      }
    }

    expect(totalChecked).toBe(10_000);
    expect(mismatches).toEqual([]);

    // Hostile JS inputs: short-circuit order prevents throwing getter on later field when earlier field fails!
    let getterTriggered = false;
    const hostileGetterObj = {
      orderId: 123, // fails immediately on first property
      get createdAt(): string {
        getterTriggered = true;
        throw new Error("should not be read when earlier property failed!");
      },
    };
    expect(refIs(NestedEncodeErrorSchema, hostileGetterObj)).toBe(false);
    expect(ProdAOT.isNestedEncodeError(hostileGetterObj)).toBe(false);
    expect(getterTriggered).toBe(false);

    // Proxy wrapping valid object behaves identically in Ref & AOT
    const proxyObj = new Proxy(
      { a: 1, b: 2 },
      {
        get(target, prop, recv): unknown {
          return Reflect.get(target, prop, recv) as unknown;
        },
      },
    );
    expect(ProdAOT.isBoundedProps(proxyObj)).toBe(refIs(BoundedPropsSchema, proxyObj));
    expect(ProdAOT.decodeBoundedProps(proxyObj)).toEqual(refDecode(BoundedPropsSchema, proxyObj));

    // Sparse array & Symbol keys
    const sparse = new Array<unknown>(3);
    expect(ProdAOT.isBoundedProps(sparse)).toBe(false);
    const withSym = { a: 1, [Symbol("hidden")]: "ignored" };
    expect(ProdAOT.isBoundedProps(withSym)).toBe(refIs(BoundedPropsSchema, withSym));
  });

  test("ArkType-style human-readable error summaries & bracket paths (en & zh-CN)", () => {
    expect(formatPath(["items", 1, "unitPrice"])).toBe("items[1].unitPrice");
    expect(formatPath(["weird key", 0, "x"])).toBe('["weird key"][0].x');

    const bad = ProdAOT.decodeNestedEncodeError({
      orderId: "not-uuid",
      createdAt: "bad",
      meta: { ledgerId: "abc" },
      items: [{ sku: "", unitPrice: "xyz" }],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;

    const enSummary = summarizeIssues(bad.issues, "en");
    const zhSummary = summarizeIssues(bad.issues, "zh-CN");
    expect(enSummary).toContain("items[0].sku");
    expect(enSummary).toContain("orderId");
    expect(enSummary).toContain("• ");
    expect(zhSummary).toContain("items[0].sku");
    expect(zhSummary).toContain("• ");
  });
});
