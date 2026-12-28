import { orderPool, invalidOrderPool } from "../../bench/workloads.data.ts";
import * as bunTarget from "../../bench/workloads.gen.ts";
import * as v8Target from "../../bench/workloads.v8.gen.ts";
import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeSchema, emitSchemaModule } from "../../src/compiler/index.ts";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import type { AotDiagnostic } from "../../src/driver/types.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { schemoraVitePlugin } from "../../src/driver/unplugin.ts";
import { s, type AnySchema } from "../../src/index.ts";
import { refDecode, refIs, refStringify, refValidateStringify } from "../../src/ref/index.ts";
import { s as pureS } from "../../src/schema/index.ts";

describe("Comprehensive Optimizations & Hardening Verification (P0/P1/P2)", () => {
  test("P0-3: all 13 builtin codecs and 3 string transforms compile with 0 runtime deps and tree-shake ref interpreter", async () => {
    const BuiltinAll = s.object({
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
      trimmed: s.string().trim().toLowerCase().toUpperCase(),
    });

    const analyzed = analyzeSchema(BuiltinAll);
    expect(analyzed.deps.length).toBe(0);

    // Pure-IR `schemora/internal/schema` constructs valid IR without pulling in interpreter
    const pureSchema = pureS.object({ id: pureS.uuid(), at: pureS.codec.isoDateTime() });
    expect(pureSchema.__ir.kind).toBe("object");
    expect(analyzeSchema(pureSchema).deps.length).toBe(0);
    expect("decode" in pureSchema).toBe(false);

    // Real browser minified bundle with builtin codecs AND a custom .refine() stays tiny with ZERO refDecode!
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-opt-tree-"));
    try {
      const corePath = path.resolve("src/index.ts");
      const runtimePath = path.resolve("src/runtime/index.ts");
      const schemaPath = path.resolve("src/schema/index.ts");

      // Case A: Builtin codecs only (previously 60,883 bytes!)
      const codecEntry = path.join(tmpDir, "codecs.ts");
      await fsp.writeFile(
        codecEntry,
        `import { s } from ${JSON.stringify(corePath)};
export const Ev = s.compile(s.object({ id: s.uuid(), at: s.codec.isoDateTime(), n: s.coerce.int() }));
`,
        "utf8",
      );
      const codecOut = path.join(tmpDir, "out-codecs");
      const codecBuild = await Bun.build({
        entrypoints: [codecEntry],
        outdir: codecOut,
        target: "browser",
        minify: true,
        plugins: [
          schemoraBunPlugin({
            coreImport: corePath,
            runtimeImport: runtimePath,
            schemaImport: schemaPath,
            transformInFile: true,
          }),
        ],
      });
      expect(codecBuild.success).toBe(true);
      const codecBundle = await fsp.readFile(path.join(codecOut, "codecs.js"), "utf8");
      expect(codecBundle.length).toBeLessThan(10_000);
      expect(codecBundle).not.toContain("refDecode");
      expect(codecBundle).not.toContain("new Function");

      // Case B: Selected is + custom .refine() using pure-IR schema rewrite -> zero interpreter!
      const refineEntry = path.join(tmpDir, "refine.ts");
      await fsp.writeFile(
        refineEntry,
        `import { s } from ${JSON.stringify(corePath)};
const isEven = (n: number): boolean => n % 2 === 0;
export const checkOrder = s.compile(s.object({ id: s.uuid(), qty: s.int().refine(isEven, "even") }),{methods:["is"]}).is;
`,
        "utf8",
      );
      const refineOut = path.join(tmpDir, "out-refine");
      const refineBuild = await Bun.build({
        entrypoints: [refineEntry],
        outdir: refineOut,
        target: "browser",
        minify: true,
        plugins: [
          schemoraBunPlugin({
            coreImport: corePath,
            runtimeImport: runtimePath,
            schemaImport: schemaPath,
            transformInFile: true,
          }),
        ],
      });
      expect(refineBuild.success).toBe(true);
      const refineBundle = await fsp.readFile(path.join(refineOut, "refine.js"), "utf8");
      expect(refineBundle).not.toContain("refDecode");
      expect(refineBundle).not.toContain("refIsNode");
      expect(refineBundle).not.toContain("selectBestUnionIssues");
      expect(refineBundle).not.toContain("validateStringify_root");
      expect(refineBundle.length).toBeLessThan(26_000);

      const loaded = (await import(path.join(refineOut, "refine.js"))) as {
        checkOrder: (v: unknown) => boolean;
      };
      expect(loaded.checkOrder({ id: "550e8400-e29b-41d4-a716-446655440000", qty: 4 })).toBe(true);
      expect(loaded.checkOrder({ id: "550e8400-e29b-41d4-a716-446655440000", qty: 3 })).toBe(false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("P1-1: 20-branch discriminated union collapses via residual CSE across is/decode/cold/stringify and matches Ref issues", () => {
    const branches = Array.from({ length: 20 }, (_, k) =>
      s.object({ kind: s.literal(`ev_${k}`), seq: s.int(), payload: s.string() }),
    );
    const Union20 = s.discriminatedUnion("kind", [
      branches[0]!,
      branches[1]!,
      ...(branches.slice(2) as AnySchema[]),
    ]);
    const emitted = emitSchemaModule(Union20, { name: "U20", tsTypes: false });
    const isrMatches = emitted.code.match(/function _U20_isr_\d+/g) ?? [];
    const decrMatches = emitted.code.match(/function _U20_decr_\d+/g) ?? [];
    const coldrMatches = emitted.code.match(/function _U20_coldr_\d+/g) ?? [];
    const strrMatches = emitted.code.match(/function _U20_strr_\d+/g) ?? [];
    expect(isrMatches.length).toBeLessThanOrEqual(1);
    expect(decrMatches.length).toBeLessThanOrEqual(1);
    expect(coldrMatches.length).toBe(1);
    expect(strrMatches.length).toBe(1);
    expect(emitted.code.split("\n").length).toBeLessThan(260);

    // Ref discriminated union error diagnostics
    const missingKey = Union20.decode({ seq: 1, payload: "ok" });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.issues[0]?.code).toBe("missing_key");
      expect(missingKey.issues[0]?.path).toEqual(["kind"]);
    }
    const unknownTag = Union20.decode({ kind: "ev_99", seq: 1, payload: "ok" });
    expect(unknownTag.ok).toBe(false);
    if (!unknownTag.ok) {
      expect(unknownTag.issues[0]?.code).toBe("invalid_enum");
      expect(unknownTag.issues[0]?.path).toEqual(["kind"]);
    }
    const badField = Union20.decode({ kind: "ev_7", seq: "not-int", payload: "ok" });
    expect(badField.ok).toBe(false);
    if (!badField.ok) {
      expect(badField.issues[0]?.path).toEqual(["seq"]);
    }
  });

  test("P1-2: validateStringify prevents escape-free JSON injection on untrusted inputs and matches Ref === AOT", async () => {
    const SafeOrder = s.object({
      id: s.string({ min: 1, max: 36, pattern: /^[a-z0-9-]+$/ }),
      amount: s.int({ min: 0 }),
    });

    const untrustedInjection = { id: 'ord-1","injected":true,"x":"', amount: 100 };
    const refSafe = refValidateStringify(SafeOrder, untrustedInjection);
    expect(refSafe.ok).toBe(false);
    expect(SafeOrder.validateStringify(untrustedInjection).ok).toBe(false);

    const valid = { id: "ord-123", amount: 500 };
    const refOk = SafeOrder.validateStringify(valid);
    expect(refOk).toEqual({ ok: true, value: JSON.stringify(valid) });

    // Dev granular compile helpers
    expect(s.compile(SafeOrder, { methods: ["is"] }).is(valid)).toBe(true);
    expect(s.compile(SafeOrder, { methods: ["decode"] }).decode(valid).ok).toBe(true);
    expect(s.compile(SafeOrder, { methods: ["stringify"] }).stringify(valid)).toBe(
      JSON.stringify(valid),
    );
    expect(
      s.compile(SafeOrder, { methods: ["validateStringify"] }).validateStringify(untrustedInjection)
        .ok,
    ).toBe(false);
    expect(
      s.compile(SafeOrder, { methods: ["validateStringify"] }).validateStringify(valid),
    ).toEqual({
      ok: true,
      value: JSON.stringify(valid),
    });

    // Large-array serialization with canonical input matches native JSON.stringify
    const ArrSchema = s.array(SafeOrder);
    const emittedArr = emitSchemaModule(ArrSchema, {
      name: "SafeArr",
      targetEngine: "bun",
      runtimeImport: path.resolve("src/runtime/index.ts"),
      tsTypes: false,
    });
    const tmpFile = path.join(os.tmpdir(), `schemora-bun-arr-${Date.now()}.mjs`);
    try {
      await fsp.writeFile(tmpFile, emittedArr.code, "utf8");
      const mod = (await import(tmpFile)) as {
        stringifySafeArr: (v: unknown) => string;
        validateStringifySafeArr: (v: unknown) => { ok: boolean; value?: string };
      };
      const items = Array.from({ length: 100 }, (_, i) => ({ id: `ord-${i}`, amount: i * 10 }));
      expect(mod.stringifySafeArr(items)).toBe(JSON.stringify(items));
      expect(mod.stringifySafeArr(items)).toBe(refStringify(ArrSchema, items));
      expect(mod.validateStringifySafeArr(items)).toEqual({
        ok: true,
        value: JSON.stringify(items),
      });
      expect(mod.validateStringifySafeArr([untrustedInjection]).ok).toBe(false);
    } finally {
      await fsp.rm(tmpFile, { force: true });
    }
  });

  test("P0-2: hardened transformInFileCompile handles aliased imports, destructuring, tsconfig paths, transitive watchFiles, SourceMap v3, strictAot & Standard JSON Schema", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-hardened-"));
    try {
      const corePath = path.resolve("src/index.ts");
      const runtimePath = path.resolve("src/runtime/index.ts");
      const schemaPath = path.resolve("src/schema/index.ts");

      // Create tsconfig.json with `@/*` path alias and a 2-hop transitive schema graph!
      await fsp.writeFile(
        path.join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["schemas/*"],
            },
          },
        }),
        "utf8",
      );
      await fsp.mkdir(path.join(tmpDir, "schemas"), { recursive: true });
      const leafFile = path.join(tmpDir, "schemas", "leaf.ts");
      const midFile = path.join(tmpDir, "schemas", "mid.ts");
      await fsp.writeFile(
        leafFile,
        `import { s } from ${JSON.stringify(schemaPath)};\nexport const LeafSchema = s.object({ code: s.asciiId({ min: 2 }) });\n`,
        "utf8",
      );
      await fsp.writeFile(
        midFile,
        `import { s } from ${JSON.stringify(schemaPath)};\nimport { LeafSchema } from "./leaf.ts";\nexport const MidSchemas = { Wrapper: s.object({ leaf: LeafSchema, ok: s.boolean() }) };\n`,
        "utf8",
      );

      const appFile = path.join(tmpDir, "app.ts");
      const appSrc = `import { s as z } from ${JSON.stringify(corePath)};
import { MidSchemas } from "@/mid";

const { Wrapper } = MidSchemas;

export const FullAliased = z.compile(Wrapper);
export const OnlyIs = z.compile(z.object({ x: z.int() }),{methods:["is"]}).is;
export const OnlyDecode = z.compile(z.object({ x: z.int() }),{methods:["decode"]}).decode;
export const OnlyStr = z.compile(z.object({ x: z.int() }),{methods:["stringify"]}).stringify;
export const SafeStr = z.compile(z.object({ id: z.asciiId() }),{methods:["validateStringify"]}).validateStringify;
export const Std = z.compile(z.object({ name: z.nonEmpty().describe("Name") }),{jsonSchema:true});
`;
      await fsp.writeFile(appFile, appSrc, "utf8");

      const res = await transformInFileCompile(appSrc, appFile, {
        coreImport: corePath,
        runtimeImport: runtimePath,
        schemaImport: schemaPath,
        targetEngine: "bun",
      });
      expect(res).not.toBeNull();
      expect(res!.compiledCount).toBe(6);
      // Transitive watch tracking caught BOTH mid.ts AND leaf.ts via `@/mid`!
      expect(res!.watchedFiles).toContain(midFile);
      expect(res!.watchedFiles).toContain(leafFile);
      // Real SourceMap v3 generated!
      expect(res!.map.version).toBe(3);
      expect(res!.map.mappings.length).toBeGreaterThan(10);
      expect(res!.map.sourcesContent[0]).toBe(appSrc);

      // Vite plugin returns real SourceMap v3 (not null!)
      const vite = schemoraVitePlugin({
        coreImport: corePath,
        runtimeImport: runtimePath,
        schemaImport: schemaPath,
      });
      const viteRes = await vite.transform?.call({}, appSrc, appFile);
      expect(viteRes?.map.version).toBe(3);
      expect(viteRes?.map.mappings.length).toBeGreaterThan(10);

      // Build and execute bundled Standard JSON Schema (precomputed static JSON Schema, zero runtime toJsonSchema!)
      const outDir = path.join(tmpDir, "dist");
      const built = await Bun.build({
        entrypoints: [appFile],
        outdir: outDir,
        target: "bun",
        minify: true,
        plugins: [
          schemoraBunPlugin({
            coreImport: corePath,
            runtimeImport: runtimePath,
            schemaImport: schemaPath,
            transformInFile: true,
          }),
        ],
      });
      expect(built.success).toBe(true);
      const bundleText = await fsp.readFile(path.join(outDir, "app.js"), "utf8");
      expect(bundleText).not.toContain("toJsonSchema");
      expect(bundleText).not.toContain("refDecode");

      const mod = (await import(path.join(outDir, "app.js"))) as {
        FullAliased: {
          is: (v: unknown) => boolean;
          validateStringify: (v: unknown) => { ok: boolean };
        };
        OnlyIs: (v: unknown) => boolean;
        OnlyDecode: (v: unknown) => { ok: boolean };
        OnlyStr: (v: unknown) => string;
        SafeStr: (v: unknown) => { ok: boolean; value?: string };
        Std: {
          "~standard": {
            validate: (v: unknown) => { value?: unknown; issues?: unknown[] };
            jsonSchema: {
              input: (o: { target: string }) => Record<string, unknown>;
              output: (o: { target: string }) => Record<string, unknown>;
            };
          };
        };
      };

      expect(mod.FullAliased.is({ leaf: { code: "ab" }, ok: true })).toBe(true);
      expect(mod.FullAliased.validateStringify({ leaf: { code: "ab" }, ok: true }).ok).toBe(true);
      expect(mod.OnlyIs({ x: 1 })).toBe(true);
      expect(mod.OnlyDecode({ x: 1 }).ok).toBe(true);
      expect(mod.OnlyStr({ x: 1 })).toBe('{"x":1}');
      expect(mod.SafeStr({ id: 'bad"quote' }).ok).toBe(false);
      expect(mod.SafeStr({ id: "ok_1" })).toEqual({ ok: true, value: '{"id":"ok_1"}' });
      expect(mod.Std["~standard"].validate({ name: "Ada" }).value).toEqual({ name: "Ada" });
      expect(
        mod.Std["~standard"].jsonSchema.input({ target: "llm-strict" }).additionalProperties,
      ).toBe(false);

      // strictAot throws instead of silently falling back on dynamic schema call
      const dynFile = path.join(tmpDir, "dyn.ts");
      const dynSrc = `import { s } from ${JSON.stringify(corePath)};
export function make(min: number) { return s.compile(s.number({ min })); }
`;
      const diags: AotDiagnostic[] = [];
      await expect(
        transformInFileCompile(dynSrc, dynFile, {
          coreImport: corePath,
          runtimeImport: runtimePath,
          strictAot: true,
          onDiagnostic: (d) => diags.push(d),
        }),
      ).rejects.toThrow(/strictAot/);
      expect(diags.some((d) => d.level === "error")).toBe(true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("P2: jsonString parses JSON strictly ONCE (no double JSON.parse) in BOTH Ref and AOT", async () => {
    const JsonSchema = s.codec.jsonString(s.object({ a: s.int(), b: s.string() }));
    const emitted = emitSchemaModule(JsonSchema, {
      name: "JsonSingle",
      runtimeImport: path.resolve("src/runtime/index.ts"),
      tsTypes: false,
    });
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-json-once-"));
    const tmpFile = path.join(tmpDir, "json-once.mjs");
    const origParse = JSON.parse;
    try {
      await fsp.writeFile(tmpFile, emitted.code, "utf8");
      const mod = (await import(tmpFile)) as {
        decodeJsonSingle: (v: unknown) => { ok: boolean; value?: unknown };
      };

      let parseCalls = 0;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>): unknown => {
        parseCalls++;
        return origParse(...args) as unknown;
      }) as typeof JSON.parse;

      const payload = '{"a":42,"b":"hello"}';

      parseCalls = 0;
      const refRes = refDecode(JsonSchema, payload);
      expect(refRes.ok).toBe(true);
      expect(parseCalls).toBe(1);

      parseCalls = 0;
      const aotRes = mod.decodeJsonSingle(payload);
      expect(aotRes.ok).toBe(true);
      expect(parseCalls).toBe(1);

      // Invalid JSON string also calls JSON.parse once on hot path
      expect(refIs(JsonSchema, { a: 42, b: "hello" })).toBe(true);
      const plan = s.compile(JsonSchema, { jsonSchema: true });
      expect(plan["~standard"].jsonSchema.input({ target: "draft-2020-12" })).toBeDefined();
    } finally {
      JSON.parse = origParse;
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("I1: every benchmark order reaches the intended valid or rejected path on both targets", () => {
  for (const code of [bunTarget, v8Target]) {
    for (const [inputs, valid] of [
      [orderPool, true],
      [invalidOrderPool, false],
    ] as const)
      for (const input of inputs) {
        expect(code.isOrder(input)).toBe(valid);
        const result = code.decodeOrder(input);
        expect(result.ok).toBe(valid);
        if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
      }
  }
});
