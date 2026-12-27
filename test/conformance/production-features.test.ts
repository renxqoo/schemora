import { describe, expect, test } from "bun:test";
import path from "node:path";
import { analyzeSchema, detectReDoSRisk, SchemaCompileError } from "../../src/compiler/index.ts";
import {
  schemoraEsbuildPlugin,
  schemoraRollupPlugin,
  schemoraVitePlugin,
} from "../../src/driver/unplugin.ts";
import { asyncSchema } from "../../src/async/index.ts";
import {
  flattenIssues,
  formatIssue,
  formatIssues,
  s,
  toJsonSchema,
  treeifyIssues,
  ValidationError,
  type Branded,
} from "../../src/index.ts";
import { refDecode, refEncode, refIs, refStringify } from "../../src/ref/index.ts";
import * as AOT from "../fixtures/production.gen.ts";
import {
  BoundedPropsSchema,
  BoundedRecordSchema,
  CatchReadonlyBrandSchema,
  ChecksPipelineSchema,
  CollectionsAndClassSchema,
  CustomBox,
  DeepRecursiveSchema,
  IntersectionObjectSchema,
  IntersectionScalarSchema,
  NestedEncodeErrorSchema,
  type DeepNode,
} from "../fixtures/production.schema.ts";

describe("Production Features Conformance (Ref === Compiled AOT)", () => {
  test("s.intersection: merges objects with codecs, ulid, ipv4, ipv6 + validates scalar intersections", () => {
    const validUlid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const wire = {
      id: validUlid,
      createdAt: "2026-06-15T12:30:00.000Z",
      ip: "192.168.1.42",
      ipv6: "2001:db8::ff00:42:8329",
    };

    // is() checks DOMAIN type (createdAt: Date), NOT wire string!
    expect(refIs(IntersectionObjectSchema, wire)).toBe(false);
    expect(AOT.isIntersectionObject(wire)).toBe(false);

    const refDec = refDecode(IntersectionObjectSchema, wire);
    const aotDec = AOT.decodeIntersectionObject(wire);
    expect(refDec.ok).toBe(true);
    expect(aotDec.ok).toBe(true);
    if (refDec.ok && aotDec.ok) {
      expect(aotDec.value).toEqual(refDec.value);
      expect(aotDec.value.createdAt).toBeInstanceOf(Date);
      expect(aotDec.value.ip).toBe("192.168.1.42");
      expect(refIs(IntersectionObjectSchema, aotDec.value)).toBe(true);
      expect(AOT.isIntersectionObject(aotDec.value)).toBe(true);

      const refEnc = refEncode(IntersectionObjectSchema, refDec.value);
      const aotEnc = AOT.encodeIntersectionObject(aotDec.value);
      expect(refEnc.ok).toBe(true);
      expect(aotEnc.ok).toBe(true);
      if (refEnc.ok && aotEnc.ok) {
        expect(aotEnc.value).toEqual(wire);
        expect(refEnc.value).toEqual(wire);
      }
    }

    // Invalid ULID (contains forbidden letter 'I'/'L'/'O'/'U' or wrong length), invalid IPv4/IPv6
    for (const bad of [
      { ...wire, id: "01ARZ3NDEKTSV4RRFFQ69G5FA!" },
      { ...wire, id: "01ARZ3NDEKTSV4RRFFQ69G5FAO" }, // 'O' is invalid in Crockford base32
      { ...wire, ip: "256.1.1.1" },
      { ...wire, ip: "01.1.1.1" },
      { ...wire, ipv6: "2001:db8:::1" },
    ]) {
      expect(refIs(IntersectionObjectSchema, bad)).toBe(false);
      expect(AOT.isIntersectionObject(bad)).toBe(false);
      expect(refDecode(IntersectionObjectSchema, bad).ok).toBe(false);
      expect(AOT.decodeIntersectionObject(bad).ok).toBe(false);
    }

    // Scalar intersection + startsWith / endsWith / includes
    for (const [val, expected] of [
      ["usr_admin_v1", true],
      ["usr_superadmin_v1", true],
      ["usr_user_v1", false], // missing includes "admin"
      ["admin_v1", false], // missing startsWith "usr_"
      ["usr_admin_v2", false], // missing endsWith "_v1"
      [123, false],
    ] as const) {
      expect(refIs(IntersectionScalarSchema, val)).toBe(expected);
      expect(AOT.isIntersectionScalar(val)).toBe(expected);
      expect(refDecode(IntersectionScalarSchema, val).ok).toBe(expected);
      expect(AOT.decodeIntersectionScalar(val).ok).toBe(expected);
    }

    // JSON Schema emits allOf for intersection
    const js = toJsonSchema(IntersectionObjectSchema);
    expect(Array.isArray(js.allOf)).toBe(true);
  });

  test("s.map, s.set, s.instanceOf: validates, clones, encodes, and rejects bad elements/classes", () => {
    const valid = {
      tags: new Set(["alpha", "beta"]),
      scores: new Map([
        ["alice", 10],
        ["bob", 0],
      ]),
      payload: new Uint8Array([1, 2, 3]),
      box: new CustomBox("shipping"),
    };

    expect(refIs(CollectionsAndClassSchema, valid)).toBe(true);
    expect(AOT.isCollectionsAndClass(valid)).toBe(true);

    const refDec = refDecode(CollectionsAndClassSchema, valid);
    const aotDec = AOT.decodeCollectionsAndClass(valid);
    expect(refDec.ok).toBe(true);
    expect(aotDec.ok).toBe(true);
    if (refDec.ok && aotDec.ok) {
      expect(aotDec.value.tags).toEqual(valid.tags);
      expect(aotDec.value.scores).toEqual(valid.scores);
      expect(aotDec.value.payload).toBeInstanceOf(Uint8Array);
      expect(aotDec.value.box).toBeInstanceOf(CustomBox);
      // Encodable round-trip
      const aotEnc = AOT.encodeCollectionsAndClass(aotDec.value);
      const refEnc = refEncode(CollectionsAndClassSchema, refDec.value);
      expect(aotEnc.ok).toBe(true);
      expect(refEnc.ok).toBe(true);
    }

    const invalids = [
      { ...valid, tags: new Set() }, // < min 1
      { ...valid, tags: new Set(["a", "b", "c", "d", "e", "f"]) }, // > max 5
      { ...valid, tags: new Set([""]) }, // empty string element
      { ...valid, tags: ["alpha"] }, // Array instead of Set
      { ...valid, scores: new Map() }, // < min 1
      { ...valid, scores: new Map([["alice", -1]]) }, // negative value
      { ...valid, scores: new Map([["", 1]]) }, // empty key
      { ...valid, payload: new Int8Array([1, 2]) }, // wrong TypedArray class
      { ...valid, box: { label: "fake" } }, // plain object instead of CustomBox instance
    ];
    for (const bad of invalids) {
      expect(refIs(CollectionsAndClassSchema, bad)).toBe(false);
      expect(AOT.isCollectionsAndClass(bad)).toBe(false);
      expect(refDecode(CollectionsAndClassSchema, bad).ok).toBe(false);
      expect(AOT.decodeCollectionsAndClass(bad).ok).toBe(false);
    }
  });

  test("s.catch, s.readonly, s.brand, and base64 format work identically in Ref & AOT", () => {
    const validUlid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const validInput = {
      userId: validUlid,
      role: "admin",
      retries: 5,
      token: "SGVsbG8gd29ybGQ=",
    };
    const fallbackInput = {
      userId: validUlid,
      role: "SUPERUSER_INVALID", // falls back to "user"
      retries: "not-a-number", // falls back to () => 3
      token: "YWJjZA==",
    };

    const refOk = refDecode(CatchReadonlyBrandSchema, validInput);
    const aotOk = AOT.decodeCatchReadonlyBrand(validInput);
    expect(refOk.ok).toBe(true);
    expect(aotOk.ok).toBe(true);
    if (aotOk.ok) {
      // Compile-time brand verification (Branded<string, "UserId">)
      const brandedId: Branded<string, "UserId"> = aotOk.value.userId;
      expect<string>(brandedId).toBe(validUlid);
      expect(aotOk.value.role).toBe("admin");
      expect(aotOk.value.retries).toBe(5);
    }

    const refFb = refDecode(CatchReadonlyBrandSchema, fallbackInput);
    const aotFb = AOT.decodeCatchReadonlyBrand(fallbackInput);
    expect(refFb.ok).toBe(true);
    expect(aotFb.ok).toBe(true);
    if (refFb.ok && aotFb.ok) {
      expect(aotFb.value).toEqual(refFb.value);
      expect(aotFb.value.role).toBe("user");
      expect(aotFb.value.retries).toBe(3);
    }

    // Invalid base64 still fails cleanly
    for (const badToken of ["not!base64", "abc", "a===", "====="]) {
      const bad = { ...validInput, token: badToken };
      expect(refIs(CatchReadonlyBrandSchema, bad)).toBe(false);
      expect(AOT.isCatchReadonlyBrand(bad)).toBe(false);
      expect(refDecode(CatchReadonlyBrandSchema, bad).ok).toBe(false);
      expect(AOT.decodeCatchReadonlyBrand(bad).ok).toBe(false);
    }
  });

  test("minProps / maxProps on object & record + fluent string/number pipelines", () => {
    for (const [obj, expected] of [
      [{}, false], // < minProps 1
      [{ a: 1 }, true],
      [{ a: 1, b: 2 }, true],
      [{ a: 1, b: 2, c: 3 }, false], // > maxProps 2
      [{ a: 1, extra: "ok" }, true], // passthrough counts toward key count (2 <= 2)
      [{ a: 1, b: 2, extra: "too-many" }, false], // 3 > 2
    ] as const) {
      expect(refIs(BoundedPropsSchema, obj)).toBe(expected);
      expect(AOT.isBoundedProps(obj)).toBe(expected);
      expect(refDecode(BoundedPropsSchema, obj).ok).toBe(expected);
      expect(AOT.decodeBoundedProps(obj).ok).toBe(expected);
    }

    for (const [rec, expected] of [
      [{}, false],
      [{ k1: 1 }, true],
      [{ k1: 1, k2: 2, k3: 3 }, true],
      [{ k1: 1, k2: 2, k3: 3, k4: 4 }, false],
    ] as const) {
      expect(refIs(BoundedRecordSchema, rec)).toBe(expected);
      expect(AOT.isBoundedRecord(rec)).toBe(expected);
    }

    // Tree-shakable checks pipeline
    const raw = {
      slug: "  APP-Core-Service-PROD  ",
      count: 42,
      flags: 0xffffffff,
      delta: -0.5,
      cap: 0,
      upper: "hello",
    };
    const refP = refDecode(ChecksPipelineSchema, raw);
    const aotP = AOT.decodeChecksPipeline(raw);
    expect(refP.ok).toBe(true);
    expect(aotP.ok).toBe(true);
    if (refP.ok && aotP.ok) {
      expect(aotP.value).toEqual(refP.value);
      expect(aotP.value.slug).toBe("app-core-service-prod");
      expect(aotP.value.upper).toBe("HELLO");
    }

    // Out-of-range int32 / uint32 / positive / negative / nonPositive
    for (const bad of [
      { ...raw, count: 0 }, // positive fails
      { ...raw, count: 2147483648 }, // int32 overflow
      { ...raw, flags: -1 }, // uint32 fails
      { ...raw, flags: 4294967296 }, // uint32 overflow
      { ...raw, delta: 0 }, // negative fails
      { ...raw, cap: 1 }, // nonPositive fails
      { ...raw, slug: "  app-other-prod  " }, // missing includes "core"
    ]) {
      expect(refDecode(ChecksPipelineSchema, bad).ok).toBe(false);
      expect(AOT.decodeChecksPipeline(bad).ok).toBe(false);
    }
  });

  test("encode cold error collector reports exact nested field paths (not generic root [])", () => {
    const validDomain = {
      orderId: "550e8400-e29b-41d4-a716-446655440000",
      createdAt: new Date("2026-06-15T12:00:00.000Z"),
      meta: { ledgerId: 1234567890123456789n },
      items: [
        { sku: "BOOK-1", unitPrice: 12.5 },
        { sku: "BOOK-2", unitPrice: 99.95 },
      ],
    };

    const okEnc = AOT.encodeNestedEncodeError(validDomain);
    expect(okEnc.ok).toBe(true);

    // 1. Corrupt nested array item codec input: NaN fails finite number on domain side
    const badItemPrice = {
      ...validDomain,
      items: [
        { sku: "BOOK-1", unitPrice: 12.5 },
        { sku: "BOOK-2", unitPrice: Number.NaN },
      ],
    };
    const rItem = AOT.encodeNestedEncodeError(badItemPrice);
    const refItem = refEncode(NestedEncodeErrorSchema, badItemPrice);
    expect(rItem.ok).toBe(false);
    expect(refItem.ok).toBe(false);
    if (!rItem.ok && !refItem.ok) {
      expect(rItem.issues[0]?.path).toEqual(["items", 1, "unitPrice"]);
      expect(refItem.issues[0]?.path).toEqual(["items", 1, "unitPrice"]);
    }

    // 2. Corrupt nested object codec input: invalid Date at ["createdAt"]
    const badDate = { ...validDomain, createdAt: new Date("invalid") };
    const rDate = AOT.encodeNestedEncodeError(badDate);
    expect(rDate.ok).toBe(false);
    if (!rDate.ok) {
      expect(rDate.issues[0]?.path).toEqual(["createdAt"]);
    }

    // 3. Corrupt nested bigint at ["meta", "ledgerId"]
    const badLedger = {
      ...validDomain,
      meta: { ledgerId: "not-a-bigint" as unknown as bigint },
    };
    const rLedger = AOT.encodeNestedEncodeError(badLedger);
    expect(rLedger.ok).toBe(false);
    if (!rLedger.ok) {
      expect(rLedger.issues[0]?.path).toEqual(["meta", "ledgerId"]);
    }

    // 4. Extra key in strict object during encode reports ["sneaky"]
    const badExtra = { ...validDomain, sneaky: true };
    const rExtra = AOT.encodeNestedEncodeError(badExtra);
    expect(rExtra.ok).toBe(false);
    if (!rExtra.ok) {
      expect(rExtra.issues[0]?.path).toEqual(["sneaky"]);
      expect(rExtra.issues[0]?.code).toBe("unrecognized_key");
    }
  });

  test("maxDepth recursion guard prevents stack overflow on 200-level deep structures (Ref & AOT)", () => {
    function buildChain(depth: number): DeepNode {
      let node: DeepNode = { id: depth, next: null };
      for (let i = depth - 1; i >= 1; i--) {
        node = { id: i, next: node };
      }
      return node;
    }

    // Shallow (50 <= 128): passes cleanly
    const shallow = buildChain(50);
    expect(refIs(DeepRecursiveSchema, shallow)).toBe(true);
    expect(AOT.isDeepRecursive(shallow)).toBe(true);
    expect(refDecode(DeepRecursiveSchema, shallow).ok).toBe(true);
    expect(AOT.decodeDeepRecursive(shallow).ok).toBe(true);
    expect(AOT.stringifyDeepRecursive(shallow)).toBe(refStringify(DeepRecursiveSchema, shallow));

    // Deep (200 > default maxDepth 128): cleanly returns false / { ok: false }, NEVER crashes stack!
    const deep = buildChain(200);
    expect(refIs(DeepRecursiveSchema, deep)).toBe(false);
    expect(AOT.isDeepRecursive(deep)).toBe(false);

    const refDec = refDecode(DeepRecursiveSchema, deep);
    const aotDec = AOT.decodeDeepRecursive(deep);
    expect(refDec.ok).toBe(false);
    expect(aotDec.ok).toBe(false);
    if (!refDec.ok && !aotDec.ok) {
      expect(refDec.issues[0]?.code).toBe("too_big");
      expect(aotDec.issues[0]?.code).toBe("too_big");
      expect(aotDec.issues[0]?.message).toContain("max depth");
    }

    const refEnc = refEncode(DeepRecursiveSchema, deep);
    const aotEnc = AOT.encodeDeepRecursive(deep);
    expect(refEnc.ok).toBe(false);
    expect(aotEnc.ok).toBe(false);

    expect(() => refStringify(DeepRecursiveSchema, deep)).toThrow(/Max stringify depth/);
    expect(() => AOT.stringifyDeepRecursive(deep)).toThrow(/Max stringify depth/);
  });

  test("ReDoS static heuristic flags nested quantifiers and rejects when rejectReDoS=true", () => {
    expect(detectReDoSRisk(/^(a+)+$/)).not.toBeNull();
    expect(detectReDoSRisk(/^([a-z0-9]+)*$/)).not.toBeNull();
    expect(detectReDoSRisk(/^[a-z0-9_-]{3,32}$/)).toBeNull();

    const risky = s.object({ code: s.string({ pattern: /^(a+)+$/ }) });
    const analyzed = analyzeSchema(risky);
    expect(analyzed.warnings.length).toBe(1);
    expect(analyzed.warnings[0]?.code).toBe("potential_redos");
    expect(analyzed.warnings[0]?.path).toBe("code");

    expect(() => analyzeSchema(risky, { rejectReDoS: true })).toThrow(SchemaCompileError);
  });

  test("isolated async schemas short-circuit and validate transformed outputs", async () => {
    const taken = new Set(["admin@example.com"]);
    const baseUser = s.object({ email: s.string({ format: "email" }) });

    const uniqueEmail = asyncSchema(baseUser).refine(
      async (u) => {
        await Promise.resolve();
        return !taken.has(u.email);
      },
      { message: "email already registered" },
    );

    const normalizedUser = asyncSchema(baseUser)
      .transform(s.object({ email: s.email(), domain: s.string() }), async (u) => {
        await Promise.resolve();
        return { email: u.email.toLowerCase(), domain: u.email.split("@")[1]! };
      })
      .refine(async (u) => {
        await Promise.resolve();
        return u.domain === "example.com";
      }, "domain not allowed");

    // Sync failure short-circuits before async predicate
    const badSync = await uniqueEmail.decode({ email: "not-an-email" });
    expect(badSync.ok).toBe(false);

    // Async predicate rejection
    const dup = await uniqueEmail.decode({ email: "admin@example.com" });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.issues[0]?.message).toBe("email already registered");

    // Success
    const ok = await uniqueEmail.parse({ email: "new@example.com" });
    expect(ok).toEqual({ email: "new@example.com" });

    // async transform + refinement
    const enriched = await normalizedUser.parse({ email: "Alice@example.com" });
    expect(enriched).toEqual({ email: "alice@example.com", domain: "example.com" });

    let threwValidation = false;
    try {
      await normalizedUser.parse({ email: "alice@blocked.org" });
    } catch (err) {
      threwValidation = err instanceof ValidationError;
    }
    expect(threwValidation).toBe(true);

    // Thrown error inside async refinement is captured cleanly into Result
    const throwingAsync = asyncSchema(baseUser).refine(async () => {
      await Promise.resolve();
      throw new Error("db timeout");
    });
    const errRes = await throwingAsync.decode({ email: "a@example.com" });
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) expect(errRes.issues[0]?.message).toBe("db timeout");
  });

  test("error formatting (default en, custom formatter/map, flattenIssues, treeifyIssues)", () => {
    const res = AOT.decodeNestedEncodeError({
      orderId: "not-a-uuid",
      createdAt: "bad-date",
      meta: { ledgerId: "abc" },
      items: [{ sku: "", unitPrice: "xyz" }],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;

    const enLines = formatIssues(res.issues);
    expect(enLines.length).toBeGreaterThan(0);
    expect(enLines).toContain("orderId must be a valid uuid");

    const customMsg = formatIssue(
      { path: ["age"], code: "too_small", expected: ">= 18" },
      { too_small: (i) => `Min failed: ${i.expected}` },
    );
    expect(customMsg).toBe("Min failed: >= 18");

    // Partial map honors explicit inline issue.message; function formatter has full control
    expect(
      formatIssue(
        { path: ["age"], code: "too_small", expected: ">= 18", message: "Must be adult" },
        { too_small: (i) => `Min failed: ${i.expected}` },
      ),
    ).toBe("Must be adult");
    expect(
      formatIssue(
        { path: ["age"], code: "too_small", expected: ">= 18", message: "Must be adult" },
        (i) => `[${i.code}] ${i.message ?? i.expected ?? ""}`,
      ),
    ).toBe("[too_small] Must be adult");
    // Unmapped code falls back to default English, and inherited properties are ignored
    expect(
      formatIssue({ path: ["age"], code: "missing_key" }, { too_small: () => "too small" }),
    ).toBe("is required");
    const nullProtoFmt = Object.assign(
      Object.create(null) as Record<string, (i: { expected?: string }) => string>,
      {
        too_small: (i: { expected?: string }) => `Custom ${i.expected ?? ""}`,
      },
    );
    expect(formatIssue({ path: ["age"], code: "too_small", expected: ">= 1" }, nullProtoFmt)).toBe(
      "Custom >= 1",
    );
    const inheritedFmt = Object.create({ missing_key: () => "inherited" }) as Record<string, never>;
    expect(formatIssue({ path: ["age"], code: "missing_key" }, inheritedFmt)).toBe("is required");

    const flat = flattenIssues(res.issues);
    expect(flat.fieldErrors.orderId?.length).toBeGreaterThan(0);

    const tree = treeifyIssues(res.issues);
    expect(tree.properties?.orderId?.errors.length).toBeGreaterThan(0);
    expect(tree.properties?.meta?.properties?.ledgerId?.errors.length).toBeGreaterThan(0);
    expect(tree.properties?.items?.items?.[0]?.properties?.sku?.errors.length).toBeGreaterThan(0);
  });

  test("universal Rollup/Vite & esbuild AOT plugins emit zero-eval ESM with watch & HMR hooks", async () => {
    const schemaPath = path.resolve("test/fixtures/production.schema.ts");

    // 1. Rollup / Vite plugin
    const vitePlugin = schemoraVitePlugin({ targetEngine: "auto" });
    expect(vitePlugin.name).toBe("schemora-aot");
    expect(schemoraRollupPlugin).toBe(schemoraVitePlugin);

    const resolvedId = vitePlugin.resolveId(
      "./production.schema.ts?aot",
      path.resolve("test/fixtures/app.ts"),
    );
    expect(resolvedId).toBe(`\0schemora-aot:${schemaPath}`);
    expect(vitePlugin.resolveId("./normal.ts")).toBeNull();

    const watched: string[] = [];
    const loadedCode = await vitePlugin.load.call(
      { addWatchFile: (f) => watched.push(f) },
      resolvedId!,
    );
    expect(watched).toContain(schemaPath);
    expect(watched).toContain(path.resolve("src/index.ts"));
    expect(loadedCode).not.toBeNull();
    expect(loadedCode!).toContain("export function isIntersectionObject");
    expect(loadedCode!).not.toContain("new Function");
    expect(loadedCode!).not.toMatch(/\beval\s*\(/);

    // Vite HMR invalidation hook
    let invalidated = false;
    const fakeVirtualMod = { id: resolvedId! };
    const hotMods = vitePlugin.handleHotUpdate?.({
      file: schemaPath,
      modules: [],
      server: {
        moduleGraph: {
          getModuleById: (id) => (id === resolvedId ? fakeVirtualMod : undefined),
          invalidateModule: () => {
            invalidated = true;
          },
        },
      },
    });
    expect(invalidated).toBe(true);
    expect(hotMods).toEqual([fakeVirtualMod]);

    // 2. esbuild plugin
    const esbuildPlugin = schemoraEsbuildPlugin({ targetEngine: "v8" });
    let resolveCb:
      | ((args: { path: string; resolveDir: string }) => { path: string; namespace: string })
      | undefined;
    let loadCb:
      | ((args: { path: string }) => Promise<
          | {
              readonly contents: string;
              readonly loader: "js" | "ts" | "tsx" | "jsx";
              readonly resolveDir: string;
              readonly watchFiles: string[];
            }
          | null
          | undefined
        >)
      | undefined;
    esbuildPlugin.setup({
      onResolve(_opts, cb) {
        resolveCb = cb;
      },
      onLoad(opts, cb) {
        if (opts.namespace === "schemora-aot") loadCb = cb;
      },
    });
    const res = resolveCb!({
      path: "./production.schema.ts?aot",
      resolveDir: path.resolve("test/fixtures"),
    });
    expect(res).toEqual({ path: schemaPath, namespace: "schemora-aot" });
    const loaded = await loadCb!({ path: res.path });
    expect(loaded).not.toBeNull();
    expect(loaded?.loader).toBe("js");
    expect(loaded?.watchFiles?.sort()).toEqual(watched.sort());
    expect(loaded?.contents).toContain("export function decodeIntersectionObject");
    expect(loaded?.contents).not.toContain("new Function");
    expect(loaded?.contents).not.toMatch(/\beval\s*\(/);
  });

  test("built dist/ exports work end-to-end as real published ESM entry points", async () => {
    const distCore = (await import(path.resolve("dist/index.js"))) as Record<string, unknown>;
    const distRuntime = (await import(path.resolve("dist/runtime/index.js"))) as Record<
      string,
      unknown
    >;
    const distCompiler = (await import(path.resolve("dist/compiler/index.js"))) as Record<
      string,
      unknown
    >;
    const distErrors = (await import(path.resolve("dist/errors/index.js"))) as Record<
      string,
      unknown
    >;
    const distAsync = (await import(path.resolve("dist/async/index.js"))) as Record<
      string,
      unknown
    >;
    const distUnplugin = (await import(path.resolve("dist/driver/unplugin.js"))) as Record<
      string,
      unknown
    >;

    expect(typeof distCore.s).toBe("object");
    expect(typeof distRuntime.validateIpv6).toBe("function");
    expect(typeof distRuntime.extractDeps).toBe("function");
    expect(distRuntime.formatIssueFallback).toBeUndefined();
    expect(typeof distCompiler.emitSchemaModule).toBe("function");
    expect(typeof distCompiler.analyzeSchema).toBe("function");
    expect(typeof distErrors.formatIssues).toBe("function");
    expect(distErrors.ZH_CN_LOCALE).toBeUndefined();
    expect(distErrors.EN_LOCALE).toBeUndefined();
    expect(typeof distAsync.asyncSchema).toBe("function");
    expect(typeof distUnplugin.schemoraVitePlugin).toBe("function");
  });
});
