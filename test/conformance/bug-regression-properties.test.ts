import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { asyncSchema } from "../../src/async/index.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import { irToTsType } from "../../src/compiler/codegen/ir-types.ts";
import { findUsedIdentifiers } from "../../src/compiler/codegen/utils.ts";
import {
  analyzeSchema,
  emitSchemaModule,
  emitSchemasModule,
  SchemaCompileError,
} from "../../src/compiler/index.ts";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import { extractPatternBindingNames, extractTopLevelDecls } from "../../src/driver/decl-scan.ts";
import { sanitizeExecArgv } from "../../src/driver/job.ts";
import { splitTopLevelArgs } from "../../src/driver/lexer.ts";
import { rewriteSchemaRootInExpr } from "../../src/driver/rewrite-compile.ts";
import { generateSourceMap } from "../../src/driver/sourcemap.ts";
import {
  detectCompileBindings,
  findCompileCalls,
  moduleFacts,
} from "../../src/driver/source-scan.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import {
  loadTsConfigPathsSync,
  resolveEsmPackageFallbackSync,
  stripJsonComments,
} from "../../src/driver/tsconfig-paths.ts";
import {
  flattenIssues,
  formatPath,
  fromJsonSchema,
  s,
  toJsonSchema,
  treeifyIssues,
  UnsupportedJsonSchemaError,
  type AnySchema,
  type Issue,
  type IssueTree,
  type Result,
  type Schema,
} from "../../src/index.ts";
import type { TemplatePattern } from "../../src/ir/ast.ts";
import { source as templatePartSource } from "../../src/ir/template-build.ts";
import { matchTemplate } from "../../src/ir/template-match.ts";
import { SchemaResources } from "../../src/json-schema/references.ts";
import { compileFastDecode } from "../../src/ref/fast-plan/convert.ts";
import {
  refDecode,
  refEncode,
  refIs,
  refStringify,
  refValidateStringify,
} from "../../src/ref/index.ts";
import { deepEqual, mergeIntersect } from "../../src/runtime/equality.ts";
import { compileAndLoadAot, createRng, pick } from "./property-support.ts";

// Real Base64-VLQ decoder (independent oracle for SourceMap v3 verification)
const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decodeVlqMappings(mappings: string): {
  genLine: number;
  genCol: number;
  srcIdx: number;
  origLine: number;
  origCol: number;
}[] {
  const out: {
    genLine: number;
    genCol: number;
    srcIdx: number;
    origLine: number;
    origCol: number;
  }[] = [];
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  const lines = mappings.split(";");
  for (let genLine = 0; genLine < lines.length; genLine++) {
    const line = lines[genLine]!;
    if (line.length === 0) continue;
    let genCol = 0;
    for (const seg of line.split(",")) {
      const fields: number[] = [];
      let i = 0;
      while (i < seg.length) {
        let value = 0;
        let shift = 0;
        let cont = true;
        while (cont) {
          const digit = VLQ_CHARS.indexOf(seg[i++]!);
          if (digit === -1) throw new Error(`Invalid VLQ char in segment: ${seg}`);
          cont = (digit & 32) !== 0;
          value += (digit & 31) << shift;
          shift += 5;
        }
        fields.push((value & 1) === 1 ? -(value >> 1) : value >> 1);
      }
      if (fields.length >= 4) {
        genCol += fields[0]!;
        srcIdx += fields[1]!;
        origLine += fields[2]!;
        origCol += fields[3]!;
        out.push({ genLine, genCol, srcIdx, origLine, origCol });
      }
    }
  }
  return out;
}

// ============================================================================
// Bugs #1 - #11 (Newly Fixed Bugs Turned into Generalized Property Tests)
// ============================================================================
describe("Newly Fixed Bugs (#1-#11) — Generalized Property Tests", () => {
  test("Bug #1: escape-free taint propagates through default/catch wrappers into every nested container/nullable/lazy", async () => {
    const hostileStrings = [
      'bad"quote',
      "back\\slash",
      "line\nbreak",
      "ctrl\u0000char",
      "lone\ud800surrogate",
      '{"inject":true}',
    ] as const;

    const baseInner = () => s.uuid();
    const schemas: Record<string, AnySchema> = {};
    const testValues: Record<string, readonly unknown[]> = {};

    for (let i = 0; i < hostileStrings.length; i++) {
      const bad = hostileStrings[i]!;
      schemas[`DefNullable_${i}`] = baseInner().nullable().default(bad);
      testValues[`DefNullable_${i}`] = [bad, null, "550e8400-e29b-41d4-a716-446655440000"];

      schemas[`CatchObj_${i}`] = s
        .object({ id: baseInner(), nested: s.array(baseInner()) })
        .catch({ id: bad, nested: [bad] });
      testValues[`CatchObj_${i}`] = [
        { id: bad, nested: [bad] },
        { id: "550e8400-e29b-41d4-a716-446655440000", nested: [] },
      ];

      schemas[`DefFactoryRecord_${i}`] = s
        .record(s.asciiId(), baseInner())
        .default(() => ({ k: bad }));
      testValues[`DefFactoryRecord_${i}`] = [
        { k: bad },
        { k: "550e8400-e29b-41d4-a716-446655440000" },
      ];

      schemas[`CatchTuple_${i}`] = s.tuple([baseInner(), s.asciiId()]).catch([bad, bad]);
      testValues[`CatchTuple_${i}`] = [[bad, bad]];

      interface TreeNode {
        readonly id: string;
        readonly next: TreeNode | null;
      }
      const Tree: Schema<TreeNode> = s.recursive<TreeNode>(
        (self) => s.object({ id: s.asciiId(), next: self.nullable() }),
        `Bug1Tree_${i}`,
      );
      schemas[`CatchLazy_${i}`] = Tree.catch({ id: bad, next: { id: bad, next: null } });
      testValues[`CatchLazy_${i}`] = [{ id: bad, next: { id: bad, next: null } }];
    }

    for (const targetEngine of ["bun", "v8"] as const) {
      const { mod, cleanup } = await compileAndLoadAot(schemas, { targetEngine });
      try {
        for (const [name, schema] of Object.entries(schemas)) {
          const aotStr = mod[`stringify${name}`] as (v: unknown) => string;
          const aotVs = mod[`validateStringify${name}`] as (v: unknown) => Result<string>;
          for (const v of testValues[name]!) {
            const refJson = refStringify(schema, v);
            const aotJson = aotStr(v);
            expect(aotJson, `${targetEngine}:${name}`).toBe(refJson);
            // Independent oracle: emitted JSON MUST parse back cleanly without syntax/injection errors!
            expect(() => {
              JSON.parse(aotJson);
            }).not.toThrow();
            expect(JSON.parse(aotJson)).toEqual(JSON.parse(refJson));
            expect(aotVs(v), `${targetEngine}:${name} vs`).toEqual(refValidateStringify(schema, v));
          }
        }
      } finally {
        await cleanup();
      }
    }
  });

  test("Bug #2 + II-8: string transforms work on never/custom/recursive/union-never and guard non-strings safely", async () => {
    // Non-string schemas must NOT expose .trim/.toLowerCase/.toUpperCase
    expect("trim" in s.number()).toBe(false);
    expect("trim" in s.object({ a: s.string() })).toBe(false);
    expect("trim" in s.string().nullable()).toBe(false);
    expect("trim" in s.string().undefinable()).toBe(false);

    // TypeScript-valid string-output schemas MUST expose .trim/.toLowerCase/.toUpperCase without crashing
    const NeverTrim = s.never().trim();
    const UnionNeverLower = s.union([s.string(), s.never()]).toLowerCase();
    const CustomLooseTrim = s.custom<string>("loose", (v): v is string => v !== undefined).trim();
    const RecStrUpper = s
      .recursive<string>(
        () => s.custom<string>("recLoose", (v): v is string => v !== null),
        "Bug2RecStr",
      )
      .toUpperCase();
    const WhenTrim = s.when(s.string(), { then: s.string(), else: s.never() }).trim();
    const DuckDefaultTrim = s
      .string()
      .default({ trim: () => "ok" } as unknown as string)
      .trim();

    const schemas = {
      NeverTrim,
      UnionNeverLower,
      CustomLooseTrim,
      RecStrUpper,
      WhenTrim,
      DuckDefaultTrim,
    };
    const inputs: readonly unknown[] = [
      "  Hello  ",
      "WORLD",
      123,
      null,
      undefined,
      { trim: () => "ok", toLowerCase: () => "ok", toUpperCase: () => "ok" },
      { trim: () => 123, toLowerCase: () => 123, toUpperCase: () => 123 },
      {
        toString() {
          throw new Error("boom");
        },
      },
      [],
      true,
    ];

    for (const targetEngine of ["bun", "v8"] as const) {
      const { mod, cleanup } = await compileAndLoadAot(schemas, { targetEngine });
      try {
        for (const [name, schema] of Object.entries(schemas)) {
          const aIs = mod[`is${name}`] as (v: unknown) => boolean;
          const aDec = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
          for (const inp of inputs) {
            expect(aIs(inp), `${targetEngine}:${name} is`).toBe(refIs(schema, inp));
            expect(aDec(inp), `${targetEngine}:${name} decode`).toEqual(refDecode(schema, inp));
          }
        }
        // Duck-typed objects with `.trim()` MUST fail uniformly with invalid_type (never call duck `.trim()`)
        const duckRes = (mod.decodeCustomLooseTrim as (v: unknown) => Result<unknown>)({
          trim: () => "ok",
        });
        expect(duckRes).toEqual({
          ok: false,
          issues: [{ path: [], code: "invalid_type", expected: "string", received: "object" }],
        });
        const defDuckRes = (mod.decodeDuckDefaultTrim as (v: unknown) => Result<unknown>)(
          undefined,
        );
        expect(defDuckRes).toEqual({
          ok: false,
          issues: [{ path: [], code: "invalid_type", expected: "string", received: "object" }],
        });
      } finally {
        await cleanup();
      }
    }
  });

  test("Bug #3: templateLiteral validates inner parts, guards negative min, and preserves max: Infinity across Ref & AOT", async () => {
    // 1. Negative min in manual TemplatePattern never scans backwards or infinite-loops
    const negPart: TemplatePattern = {
      source: "^.*-end$",
      flags: "",
      parts: [{ min: -5, max: 2 }, "-end"],
    };
    expect(matchTemplate(negPart.parts, "-end")).toBe(true);
    expect(matchTemplate(negPart.parts, "ab-end")).toBe(true);
    expect(matchTemplate(negPart.parts, "abc-end")).toBe(false);

    // 2. analyzeSchema rejects invalid/unsatisfiable inner template parts (including max: Infinity, negative min, reversed bounds)
    const badTemplates: readonly AnySchema[] = [
      s.templateLiteral(["p-", s.string({ min: 5, max: 2 })]),
      s.templateLiteral(["p-", s.string({ min: -1 })]),
      s.templateLiteral(["p-", s.string({ max: Number.POSITIVE_INFINITY })]),
      s.templateLiteral(["p-", s.number({ min: 10, max: 2 })]),
      s.templateLiteral(["p-", s.number({ multipleOf: 0 })]),
      s.templateLiteral(["p-", s.bigint({ min: 10n, max: 5n })]),
    ];
    for (const bad of badTemplates) {
      expect(() => analyzeSchema(bad)).toThrow(SchemaCompileError);
    }

    // 3. Direct matchTemplate with manual max: Infinity and valid unbounded s.templateLiteral match Ref === AOT
    const infPart: TemplatePattern = {
      source: "^id_.+_ok$",
      flags: "",
      parts: ["id_", { min: 1, max: Number.POSITIVE_INFINITY }, "_ok"],
    };
    expect(matchTemplate(infPart.parts, "id_a_ok")).toBe(true);
    expect(matchTemplate(infPart.parts, "id_123456_ok")).toBe(true);
    expect(matchTemplate(infPart.parts, "id__ok")).toBe(false);

    const UnboundedTemplate = s.templateLiteral(["id_", s.string({ min: 1 }), "_ok"]);
    const { mod, cleanup } = await compileAndLoadAot({ UnboundedTemplate });
    try {
      const aIs = mod.isUnboundedTemplate as (v: unknown) => boolean;
      const aDec = mod.decodeUnboundedTemplate as (v: unknown) => Result<unknown>;
      for (const sample of ["id_a_ok", "id_123456_ok", "id__ok", "id_a_no", "", 42]) {
        expect(aIs(sample)).toBe(refIs(UnboundedTemplate, sample));
        expect(aDec(sample)).toEqual(refDecode(UnboundedTemplate, sample));
      }
    } finally {
      await cleanup();
    }
  });

  test("Bug #4: decl-scan preserves top-level const declarations containing the word 'compile' in non-call positions", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-bug4-"));
    try {
      const corePath = path.resolve("src/index.ts");
      const runtimePath = path.resolve("src/runtime/index.ts");
      const variants = [
        `const compile = "ok";\nconst S = s.object({ a: s.literal(compile) });\nexport const V = s.compile(S);\n`,
        `const Modes = s.enum(["compile", "run", "test"]);\nexport const V = s.compile(s.object({ mode: Modes }));\n`,
        `const Desc = s.string().describe("compile target string");\nexport const V = s.compile(s.object({ d: Desc }));\n`,
        `const Helper = { compile: () => "tag" };\nconst S = s.object({ tag: s.literal(Helper.compile()) });\nexport const V = s.compile(S);\n`,
        `const S = s.object({ x: s.int() }); // compile comment\nexport const V = s.compile(S);\n`,
        `const base = s.object({ k: s.literal("compile") }), V = s.compile(base);\nexport { V };\n`,
      ];
      for (let i = 0; i < variants.length; i++) {
        const file = path.join(tmpDir, `case-${i}.ts`);
        const src = `import { s } from ${JSON.stringify(corePath)};\n${variants[i]!}`;
        await fsp.writeFile(file, src, "utf8");
        const res = await transformInFileCompile(src, file, {
          coreImport: corePath,
          runtimeImport: runtimePath,
          strictAot: true,
        });
        expect(res, `variant ${i}`).not.toBeNull();
        expect(res!.compiledCount, `variant ${i}`).toBe(1);
        const out = path.join(tmpDir, `case-${i}.out.ts`);
        await fsp.writeFile(out, res!.code, "utf8");
        const mod = (await import(out)) as { V: { mode: string } };
        expect(mod.V.mode, `variant ${i}`).toBe("aot");
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Bug #5: all numeric, date, and size builders reject NaN with RangeError", () => {
    const nanCases: readonly (() => unknown)[] = [
      () => s.string({ min: Number.NaN }),
      () => s.string({ max: Number.NaN }),
      () => s.string({ length: Number.NaN }),
      () => s.number({ min: Number.NaN }),
      () => s.number({ max: Number.NaN }),
      () => s.number({ exclusiveMin: Number.NaN }),
      () => s.number({ exclusiveMax: Number.NaN }),
      () => s.number({ multipleOf: Number.NaN }),
      () => s.date({ min: new Date(Number.NaN) }),
      () => s.date({ max: new Date(Number.NaN) }),
      () => s.blob({ minSize: Number.NaN }),
      () => s.blob({ maxSize: Number.NaN }),
      () => s.file({ minSize: Number.NaN }),
      () => s.file({ maxSize: Number.NaN }),
      () => s.uint8Array({ min: Number.NaN }),
      () => s.uint8Array({ max: Number.NaN }),
      () => s.uint8Array({ length: Number.NaN }),
      () => s.object({ a: s.int() }, { minProps: Number.NaN }),
      () => s.object({ a: s.int() }, { maxProps: Number.NaN }),
      () => s.array(s.int(), { min: Number.NaN }),
      () => s.array(s.int(), { max: Number.NaN }),
      () => s.array(s.int(), { length: Number.NaN }),
      () => s.record(s.string(), s.int(), { minProps: Number.NaN }),
      () => s.record(s.string(), s.int(), { maxProps: Number.NaN }),
      () => s.map(s.string(), s.int(), { min: Number.NaN }),
      () => s.map(s.string(), s.int(), { max: Number.NaN }),
      () => s.set(s.string(), { min: Number.NaN }),
      () => s.set(s.string(), { max: Number.NaN }),
    ];
    for (const fn of nanCases) {
      expect(fn).toThrow(RangeError);
    }
  });

  test("Bug #6: non-encodable intersections strip extras, run sibling codecs, and match Ref === AOT on stringify & validateStringify", async () => {
    const InterCodecTransform = s.intersection(
      s.object({
        day: s.codec.isoDate(),
        amt: s.codec.bigintString(),
      }),
      s.object({
        tag: s.string().trim(),
      }),
    );
    const InterNested = s.intersection(
      s.object({ meta: s.object({ a: s.int(), dt: s.codec.isoDateTime() }) }),
      s.object({ meta: s.object({ b: s.string().toLowerCase() }) }),
    );
    const InterOverlapConflict = s.intersection(
      s.object({ x: s.codec.intString() }),
      s.object({ x: s.number().transform(s.number(), (n) => n) }),
    );
    const schemas = { InterCodecTransform, InterNested, InterOverlapConflict };

    for (const targetEngine of ["bun", "v8"] as const) {
      const { mod, cleanup } = await compileAndLoadAot(schemas, { targetEngine });
      try {
        const valid1 = {
          day: new Date("2026-05-01T00:00:00.000Z"),
          amt: 9007199254740993n,
          tag: "ok",
          secretExtra: "MUST_STRIP",
        };
        const r1 = refStringify(InterCodecTransform, valid1);
        const a1 = (mod.stringifyInterCodecTransform as (v: unknown) => string)(valid1);
        expect(a1).toBe(r1);
        expect(JSON.parse(a1)).toEqual({ day: "2026-05-01", amt: "9007199254740993", tag: "ok" });
        expect(a1).not.toContain("secretExtra");

        const valid2 = {
          meta: { a: 1, dt: new Date("2026-05-01T12:00:00.000Z"), b: "low", drop: 99 },
          topDrop: true,
        };
        const r2 = refStringify(InterNested, valid2);
        const a2 = (mod.stringifyInterNested as (v: unknown) => string)(valid2);
        expect(a2).toBe(r2);
        expect(JSON.parse(a2)).toEqual({
          meta: { a: 1, dt: "2026-05-01T12:00:00.000Z", b: "low" },
        });

        // validateStringify parity across valid & invalid inputs
        for (const [name, schema, sample] of [
          ["InterCodecTransform", InterCodecTransform, valid1],
          ["InterCodecTransform", InterCodecTransform, { day: "bad", amt: 1n, tag: "ok" }],
          ["InterNested", InterNested, valid2],
          ["InterOverlapConflict", InterOverlapConflict, { x: 1 }],
        ] as const) {
          const vs = mod[`validateStringify${name}`] as (v: unknown) => Result<string>;
          expect(vs(sample), `${targetEngine}:${name}`).toEqual(
            refValidateStringify(schema, sample),
          );
        }
      } finally {
        await cleanup();
      }
    }
  });

  test("Bug #7: undefined-domain codecs encoding to defined wire values are preserved in object/record stringify across Ref === AOT", async () => {
    const undefToNull = s.codec({
      name: "undefToNull",
      wire: s.string().nullable(),
      domain: s.string().undefinable(),
      decode: (w) => (w === null ? undefined : w),
      encode: (d) => (d === undefined ? null : d),
    });
    const undefToSentinel = s.codec({
      name: "undefToSentinel",
      wire: s.string(),
      domain: s.string().undefinable(),
      decode: (w) => (w === "__NONE__" ? undefined : w),
      encode: (d) => (d === undefined ? "__NONE__" : d),
    });
    const undefToUndef = s.codec({
      name: "undefToUndef",
      wire: s.string().undefinable(),
      domain: s.string().undefinable(),
      decode: (w) => w,
      encode: (d) => d,
    });

    const Obj = s.object({
      reqNull: undefToNull,
      optNull: undefToNull.optional(),
      reqSent: undefToSentinel,
      optOmit: undefToUndef.optional(),
    });
    const Rec = s.record(s.asciiId(), undefToNull);

    // Nested codecs (wire is itself an undefinable codec): must NOT double-encode or corrupt wire value
    const outerDate = s.codec({
      name: "outerDate",
      wire: s.codec.isoDateTime().undefinable(),
      domain: s.number().undefinable(),
      decode: (w) => (w === undefined ? undefined : w.getTime()),
      encode: (d) => (d === undefined ? new Date("2025-01-01T00:00:00.000Z") : new Date(d)),
    });
    const outerBool = s.codec({
      name: "outerBool",
      wire: s.codec.stringBool().undefinable(),
      domain: s.boolean().undefinable(),
      decode: (w) => w,
      encode: (d) => (d === undefined ? false : d),
    });
    const outerChainUndef = s.codec({
      name: "outerChainUndef",
      wire: undefToSentinel,
      domain: s.string().undefinable(),
      decode: (w) => w,
      encode: (d) => d,
    });
    const NestedCodecs = s.object({
      dt: outerDate,
      flag: outerBool,
      chained: outerChainUndef,
    });

    // Non-encodable transform wrapping an undefined-domain codec & union([transform->undefinable, codec])
    const wireUndefCodec = s.codec({
      name: "wireUndefToSent",
      wire: s.string().undefinable(),
      domain: s.string().undefinable(),
      decode: (w) => w,
      encode: (d) => (d === undefined ? "SENTINEL" : d),
    });
    const TransformUndef = s.object({
      a: s.unknown().transform(wireUndefCodec, (x) => x as string | undefined),
      b: s.union([
        s.unknown().transform(s.string().undefinable(), () => undefined),
        undefToSentinel,
      ]),
    });

    // stringifyWireDirect preserved under union & lazy wrappers
    const directUndef = s.codec({
      name: "directUndef",
      wire: s.string(),
      domain: s.string().undefinable(),
      decode: (w) => (w === "NONE" ? undefined : w),
      encode: (d) => (d === undefined ? "NONE" : d),
      stringifyWireDirect: (d) => (d === undefined ? '"DIRECT_NONE"' : JSON.stringify(d)),
    });
    const DirectUnionLazy = s.object({
      u: s.union([directUndef, s.undefined()]),
      l: s.recursive<string | undefined>(() => directUndef, "DirectLazyUndef"),
    });

    const schemas = { Obj, Rec, NestedCodecs, TransformUndef, DirectUnionLazy };

    const objSamples = [
      { reqNull: undefined, optNull: undefined, reqSent: undefined, optOmit: undefined },
      { reqNull: "a", reqSent: "b" },
      { reqNull: undefined, optNull: "x", reqSent: undefined, optOmit: "y" },
    ];
    const recSamples = [{ a: undefined, b: "ok" }, {}];
    const nestedSample = { dt: undefined, flag: undefined, chained: undefined };
    const transformSample = { a: undefined, b: undefined };
    const directSample = { u: undefined, l: undefined };

    for (const targetEngine of ["bun", "v8"] as const) {
      const { mod, cleanup } = await compileAndLoadAot(schemas, { targetEngine });
      try {
        for (const sample of objSamples) {
          const refJson = refStringify(Obj, sample);
          const aotJson = (mod.stringifyObj as (v: unknown) => string)(sample);
          expect(aotJson, `${targetEngine} Obj`).toBe(refJson);
          expect((mod.validateStringifyObj as (v: unknown) => Result<string>)(sample)).toEqual(
            refValidateStringify(Obj, sample),
          );
        }
        expect(JSON.parse(refStringify(Obj, objSamples[0]!))).toEqual({
          reqNull: null,
          optNull: null,
          reqSent: "__NONE__",
        });
        for (const sample of recSamples) {
          const refJson = refStringify(Rec, sample);
          const aotJson = (mod.stringifyRec as (v: unknown) => string)(sample);
          expect(aotJson, `${targetEngine} Rec`).toBe(refJson);
          expect((mod.validateStringifyRec as (v: unknown) => Result<string>)(sample)).toEqual(
            refValidateStringify(Rec, sample),
          );
        }
        expect(JSON.parse(refStringify(Rec, recSamples[0]!))).toEqual({ a: null, b: "ok" });

        // Nested codecs: no double-encode crash or bool corruption
        const nestedRef = refStringify(NestedCodecs, nestedSample);
        expect((mod.stringifyNestedCodecs as (v: unknown) => string)(nestedSample)).toBe(nestedRef);
        expect(JSON.parse(nestedRef)).toEqual({
          dt: "2025-01-01T00:00:00.000Z",
          flag: "false",
          chained: "__NONE__",
        });
        expect(
          (mod.validateStringifyNestedCodecs as (v: unknown) => Result<string>)(nestedSample),
        ).toEqual(refValidateStringify(NestedCodecs, nestedSample));

        // Transform + union([transform->undefinable, codec])
        const trRef = refStringify(TransformUndef, transformSample);
        expect((mod.stringifyTransformUndef as (v: unknown) => string)(transformSample)).toBe(
          trRef,
        );
        expect(JSON.parse(trRef)).toEqual({ a: "SENTINEL" });
        expect(
          (mod.validateStringifyTransformUndef as (v: unknown) => Result<string>)(transformSample),
        ).toEqual(refValidateStringify(TransformUndef, transformSample));

        // Direct wire stringifier under union & lazy
        const dirRef = refStringify(DirectUnionLazy, directSample);
        expect((mod.stringifyDirectUnionLazy as (v: unknown) => string)(directSample)).toBe(dirRef);
        expect(JSON.parse(dirRef)).toEqual({ u: "DIRECT_NONE", l: "DIRECT_NONE" });
        expect(
          (mod.validateStringifyDirectUnionLazy as (v: unknown) => Result<string>)(directSample),
        ).toEqual(refValidateStringify(DirectUnionLazy, directSample));
      } finally {
        await cleanup();
      }
    }

    // Strict TS AOT check when combining non-undefinable builtin codecs with undefined-domain codecs
    const MixedUndefTs = s.object({
      u: s.union([s.codec.isoDateTime(), undefToNull]),
      c: s.when(s.date(), { then: s.codec.isoDateTime(), else: undefToNull }),
      w: s.codec({
        name: "outerDirectIsoDate",
        wire: s.codec.isoDateTime(),
        domain: s.date().undefinable(),
        decode: (d) => d,
        encode: (d) => d ?? new Date("2025-01-01T00:00:00.000Z"),
      }),
    });
    const tsTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-bug7-ts-"));
    try {
      const tsFile = path.join(tsTmp, "mixed-undef.ts");
      await fsp.writeFile(
        tsFile,
        emitSchemaModule(MixedUndefTs, {
          name: "MixedUndefTs",
          runtimeImport: path.resolve("src/runtime/index.ts"),
          tsTypes: true,
        }).code,
        "utf8",
      );
      const tsCheck = Bun.spawnSync(["bun", "check", "--no-script", tsFile]);
      expect(tsCheck.exitCode, tsCheck.stderr.toString()).toBe(0);
    } finally {
      await fsp.rm(tsTmp, { recursive: true, force: true });
    }
  });

  test("Bug #8: AOT refine cold replay never passes internal _FAIL symbol to user predicates", async () => {
    let factoryCalls = 0;
    const seenTypes: string[] = [];
    // Call 1 (hot _dec): returns 10 -> refine fails -> enters cold path
    // Call 2 (cold inner): returns 10 -> inner succeeds -> invokes _dec replay
    // Call 3 (_dec replay): throws -> _dec returns _FAIL -> refine MUST NOT be called with _FAIL!
    const Flapping = s
      .object({
        v: s.int().default(() => {
          factoryCalls++;
          if (factoryCalls === 3) throw new Error("flap-on-replay");
          return 10;
        }),
      })
      .refine((obj) => {
        seenTypes.push(typeof obj);
        if (typeof obj === "symbol") throw new Error("LEAKED_INTERNAL_FAIL_SYMBOL");
        return obj.v > 100;
      }, "gt100");

    const { mod, cleanup } = await compileAndLoadAot({ Flapping });
    try {
      const dec = mod.decodeFlapping as (v: unknown) => Result<unknown>;
      const res = dec({});
      expect(res.ok).toBe(false);
      // Call 1 ran hot refine ("object"); call 3 threw in _dec replay so cold refine was skipped!
      expect(factoryCalls).toBe(3);
      expect(seenTypes).toEqual(["object"]);
    } finally {
      await cleanup();
    }
  });

  test("Bug #9: auditSchema inspects transform.output under llm: true and audits distinct recursive schemas sharing an ID", () => {
    const ImplicitObj = s.object({ a: s.int().describe("a") }).describe("root");
    const NestedTransform = s
      .string()
      .describe("raw")
      .transform(
        s.object({
          inner: s.object({ k: s.string() }), // implicit extraKeys='strip' inside transform.output
          step: s.string().transform(s.int(), (x) => x.length),
        }),
        () => ({ inner: { k: "x" }, step: "a" }),
      );

    for (const llm of [false, true]) {
      const report = auditSchema(NestedTransform, {
        llm,
        requireExplicitExtraKeys: true,
        checkEncodable: true,
      });
      expect(
        report.findings.filter((f) => f.code === "implicit_strip").length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        report.findings.filter((f) => f.code === "non_encodable").length,
      ).toBeGreaterThanOrEqual(2);
      if (llm) {
        expect(report.findings.some((f) => f.code === "llm_missing_description")).toBe(false);
      }
    }
    expect(
      auditSchema(ImplicitObj, { llm: true, requireExplicitExtraKeys: true }).warnings.some(
        (w) => w.code === "implicit_strip",
      ),
    ).toBe(true);

    // Distinct recursive schemas with the same explicit id are BOTH audited
    interface R1 {
      readonly a: number;
      readonly next: R1 | null;
    }
    interface R2 {
      readonly d: Date;
      readonly next: R2 | null;
    }
    const RecA = s.recursive<R1>(
      (self) =>
        s
          .object({ a: s.int().describe("a"), next: self.nullable().describe("n") })
          .strict()
          .describe("r1"),
      "SharedId",
    );
    const RecB = s.recursive<R2>(
      (self) =>
        s
          .object({ d: s.date().describe("d"), next: self.nullable().describe("n") })
          .strict()
          .describe("r2"),
      "SharedId",
    );
    const bothReport = auditSchema(
      s
        .object({ first: RecA.describe("f"), second: RecB.describe("s") })
        .strict()
        .describe("root"),
      { llm: true },
    );
    expect(bothReport.warnings.some((w) => w.code === "llm_unsupported_type")).toBe(true);
  });

  test("Bug #10: tsconfig-paths package exports prefers ESM conditions over require across flat, nested, and null-blocked maps", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-bug10-"));
    try {
      const appDir = path.join(tmpDir, "app");
      await fsp.mkdir(appDir, { recursive: true });

      const cases: readonly { name: string; exports: unknown; expectedFile: string | null }[] = [
        {
          name: "pkg-req-first-import-second",
          exports: { ".": { require: "./cjs.cjs", import: "./esm.mjs" } },
          expectedFile: "esm.mjs",
        },
        {
          name: "pkg-req-first-default-second",
          exports: { ".": { require: "./cjs.cjs", default: "./def.mjs" } },
          expectedFile: "def.mjs",
        },
        {
          name: "pkg-nested-node-req-import",
          exports: { ".": { node: { require: "./cjs.cjs", import: "./esm.mjs" } } },
          expectedFile: "esm.mjs",
        },
        {
          name: "pkg-nested-node-req-only-sibling-import",
          exports: { ".": { node: { require: "./cjs.cjs" }, import: "./esm.mjs" } },
          expectedFile: "esm.mjs",
        },
        {
          name: "pkg-import-null-blocked",
          exports: { ".": { import: null, require: "./cjs.cjs" } },
          expectedFile: null,
        },
        {
          name: "pkg-node-before-import",
          exports: { ".": { require: "./cjs.cjs", node: "./node.mjs", import: "./esm.mjs" } },
          expectedFile: "node.mjs",
        },
        {
          name: "pkg-cjs-only-fallback",
          exports: { ".": { require: "./cjs.cjs" } },
          expectedFile: "cjs.cjs",
        },
      ];

      for (const c of cases) {
        const pkgDir = path.join(tmpDir, "node_modules", c.name);
        await fsp.mkdir(pkgDir, { recursive: true });
        await fsp.writeFile(path.join(pkgDir, "cjs.cjs"), "module.exports = 1;\n");
        await fsp.writeFile(path.join(pkgDir, "esm.mjs"), "export default 2;\n");
        await fsp.writeFile(path.join(pkgDir, "def.mjs"), "export default 3;\n");
        await fsp.writeFile(path.join(pkgDir, "node.mjs"), "export default 4;\n");
        await fsp.writeFile(
          path.join(pkgDir, "package.json"),
          JSON.stringify({ name: c.name, type: "module", exports: c.exports }),
        );

        // Call resolveEsmPackageFallbackSync directly so Bun.resolveSync never bypasses it!
        const resolved = resolveEsmPackageFallbackSync(c.name, appDir);
        expect(resolved, c.name).toBe(
          c.expectedFile === null ? null : path.join(pkgDir, c.expectedFile),
        );
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Bug #11: Bun AOT empty-prop array stringify passes strict TS; toJsonSchema disambiguates duplicate recursive IDs & serializes bigint defaults", async () => {
    // 11a: Bun AOT emit-stringify for array of empty objects / __proto__-only objects compiles cleanly under strict TS
    const EmptyArr = s.array(s.object({}));
    const ProtoOnlyArr = s.array(s.object({ ["__proto__"]: s.string() }));
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-bug11-"));
    try {
      const code = emitSchemaModule(EmptyArr, {
        name: "EmptyArr",
        targetEngine: "bun",
        runtimeImport: path.resolve("src/runtime/index.ts"),
        tsTypes: true,
      }).code;
      const outFile = path.join(tmpDir, "empty-arr.ts");
      await fsp.writeFile(outFile, code, "utf8");
      const check = Bun.spawnSync(["bun", "check", "--no-script", outFile]);
      expect(check.exitCode, check.stderr.toString()).toBe(0);

      const { mod, cleanup } = await compileAndLoadAot(
        { EmptyArr, ProtoOnlyArr },
        { targetEngine: "bun" },
      );
      try {
        expect((mod.stringifyEmptyArr as (v: unknown) => string)([{}, {}])).toBe("[{},{}]");
        const protoObj = Object.defineProperty({}, "__proto__", { value: "hi", enumerable: true });
        expect((mod.stringifyProtoOnlyArr as (v: unknown) => string)([protoObj])).toBe(
          refStringify(ProtoOnlyArr as AnySchema, [protoObj]),
        );
      } finally {
        await cleanup();
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }

    // 11b: Duplicate explicit recursive IDs disambiguate cleanly in toJsonSchema and round-trip via fromJsonSchema
    interface NodeA {
      readonly a: number;
      readonly next: NodeA | null;
    }
    interface NodeB {
      readonly b: string;
      readonly next: NodeB | null;
    }
    const Left = s.recursive<NodeA>(
      (self) => s.object({ a: s.int(), next: self.nullable() }),
      "Node",
    );
    const Right = s.recursive<NodeB>(
      (self) => s.object({ b: s.string(), next: self.nullable() }),
      "Node",
    );
    const Pair = s.object({ left: Left, right: Right });
    const js = toJsonSchema(Pair);
    const defs = js.$defs as Record<string, unknown>;
    expect(Object.keys(defs).length).toBe(2);
    const reimported = fromJsonSchema(js);
    const validPair = { left: { a: 1, next: { a: 2, next: null } }, right: { b: "x", next: null } };
    const invalidPair = { left: { a: 1, next: null }, right: { b: 99, next: null } };
    expect(reimported.is(validPair)).toBe(true);
    expect(reimported.is(invalidPair)).toBe(false);

    // 11c: BigInt defaults (top-level, nested, and shared DAG references) are JSON.stringify-safe
    const sharedBig = { x: 1n };
    const BigDef = s.object({
      id: s.bigint().default(42n),
      nested: s
        .object({ v: s.bigint(), list: s.array(s.bigint()) })
        .default({ v: 7n, list: [1n, 2n] }),
      shared: s
        .tuple([s.object({ x: s.bigint() }), s.object({ x: s.bigint() })])
        .default([sharedBig, sharedBig]),
    });
    const bigSchema = toJsonSchema(BigDef);
    expect(() => JSON.stringify(bigSchema)).not.toThrow();
    const bigProps = bigSchema.properties as Record<string, Record<string, unknown>>;
    expect(bigProps.id?.default).toBe(42);
    expect(bigProps.nested?.default).toEqual({ v: 7, list: [1, 2] });
    expect(bigProps.shared?.default).toEqual([{ x: 1 }, { x: 1 }]);
  });
});

// ============================================================================
// Historical Bug Upgrades: Driver, SourceMap VLQ, Error Formatting, Object Algebra
// ============================================================================
describe("Historical Bug Regressions Upgraded to Property Tests", () => {
  test("II-13: SourceMap v3 VLQ mappings invert back to exact original coordinates across randomized edits", () => {
    const rng = createRng(0x50a2ce);
    for (let trial = 0; trial < 40; trial++) {
      const lineCount = 5 + Math.floor(rng() * 15);
      const origLines = Array.from({ length: lineCount }, (_, i) => `const v${i} = ${i * 10};`);
      const original = origLines.join("\n") + "\n";

      // Create 1..3 non-overlapping edits (insert preamble + replace 1..2 spans)
      const edits: { start: number; end: number; code: string }[] = [
        { start: 0, end: 0, code: "// preamble\nimport { a } from 'b';\n" },
      ];
      let cursor = original.indexOf("\n") + 1;
      const editCount = 1 + Math.floor(rng() * 2);
      for (let e = 0; e < editCount && cursor < original.length - 5; e++) {
        const start = cursor + Math.floor(rng() * Math.min(8, original.length - cursor - 3));
        const end = Math.min(original.length - 1, start + 1 + Math.floor(rng() * 12));
        const multiLine = rng() < 0.5;
        const code = multiLine ? `((()=>{\nreturn ${e};\n})())` : `REPLACED_${e}`;
        edits.push({ start, end, code });
        cursor = end + 1;
      }

      const map = generateSourceMap(original, edits, "test.ts");
      const sortedDesc = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
      let generated = original;
      for (const ed of sortedDesc) {
        generated = generated.slice(0, ed.start) + ed.code + generated.slice(ed.end);
      }

      const genLines = generated.split("\n");
      const decoded = decodeVlqMappings(map.mappings);
      expect(decoded.length).toBeGreaterThan(0);
      for (const m of decoded) {
        expect(m.srcIdx).toBe(0);
        expect(m.genLine).toBeGreaterThanOrEqual(0);
        expect(m.genLine).toBeLessThan(genLines.length);
        expect(m.origLine).toBeGreaterThanOrEqual(0);
        expect(m.origLine).toBeLessThan(origLines.length + 1);
        expect(m.genCol).toBeGreaterThanOrEqual(0);
        expect(m.origCol).toBeGreaterThanOrEqual(0);
      }
      // Last unchanged original line MUST map to exact matching text in generated output!
      const lastOrigIdx = lineCount - 1;
      const lastMapping = decoded.find((m) => m.origLine === lastOrigIdx && m.origCol === 0);
      expect(lastMapping).toBeDefined();
      expect(genLines[lastMapping!.genLine]!.slice(lastMapping!.genCol)).toBe(
        origLines[lastOrigIdx]!,
      );
    }
  });

  test("II-14: stripJsonComments preserves arbitrary JSON payloads wrapped in comments, trailing commas, and BOM", () => {
    const rng = createRng(0x1504c);
    const trickyStrings = [
      "https://example.com/a//b",
      "/* not a comment */",
      'escaped \\" // quote',
      "trailing, ] , }",
      "plain",
    ];
    for (let i = 0; i < 60; i++) {
      const payload = {
        a: pick(rng, trickyStrings),
        b: [pick(rng, trickyStrings), i, true, null],
        c: { nested: pick(rng, trickyStrings) },
      };
      const bom = i % 3 === 0 ? "\ufeff" : "";
      const jsonc = `${bom}// leading comment\n{\n  /* block */ "a": ${JSON.stringify(payload.a)}, // inline\n  "b": [${JSON.stringify(payload.b[0])}, ${i}, true, null, /* trailing */],\n  "c": { "nested": ${JSON.stringify(payload.c.nested)}, },\n}\n`;
      expect(JSON.parse(stripJsonComments(jsonc))).toEqual(payload);
    }
  });

  test("II-14: extractPatternBindingNames, sanitizeExecArgv, and emitSchemasModule name disambiguation properties", () => {
    // Nested destructuring patterns
    const patternCases: readonly [string, readonly string[]][] = [
      ["a", ["a"]],
      ["{ a, b: c, d = { x: 1 }, ...rest }", ["a", "c", "d", "rest"]],
      ["[first, , [second = [1, 2], ...tail]]", ["first", "second", "tail"]],
      ["{ 'a-b': renamed, [comp]: val = (1, 2) }", ["renamed", "val"]],
      ["{ bad: }", []],
    ];
    for (const [pat, expected] of patternCases) {
      expect(extractPatternBindingNames(pat)).toEqual([...expected]);
    }

    // extractTopLevelDecls handles multi-declarators without losing sibling bindings
    const { decls } = extractTopLevelDecls(
      'const a = 1, { b, c: d } = { b: 2, c: 3 }, e = "compile";\n',
      [],
      new Set(),
    );
    expect([...decls.keys()].sort()).toEqual(["a", "b", "d", "e"]);

    // sanitizeExecArgv strips all dangerous eval/inspect/input-type flags while preserving safe ones
    const clean = sanitizeExecArgv([
      "--experimental-strip-types",
      "--eval",
      "process.exit(1)",
      "-e",
      "1",
      "--eval=1",
      "--print",
      "2",
      "-p",
      "2",
      "--print=2",
      "--input-type",
      "module",
      "--input-type=commonjs",
      "--expose-gc",
      "-i",
      "--interactive",
      "--inspect=9229",
      "--inspect-port",
      "9230",
      "--debug-port",
      "9231",
      "--max-old-space-size=4096",
    ]);
    expect(clean).toEqual(["--experimental-strip-types", "--max-old-space-size=4096"]);

    // emitSchemasModule disambiguates arbitrary colliding export names (User, UserSchema, User_1, etc.)
    const emitted = emitSchemasModule(
      {
        User: s.int(),
        UserSchema: s.string(),
        User_1: s.boolean(),
        User_1Schema: s.null(),
      },
      {
        schemaModuleImport: "./m.ts",
        runtimeImport: "schemora/runtime",
        ts: false,
      },
    );
    const exportedGuards = [...emitted.matchAll(/export function (is\w+)\(/g)].map((m) => m[1]!);
    expect(new Set(exportedGuards).size).toBe(4);
  });

  test("Implicit Invariant #20: Node worker_threads sanitizes uncloneable causes on streaming and done diagnostics", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-worker-diag-"));
    try {
      const boomFile = path.join(tmpDir, "boom.mjs");
      await fsp.writeFile(
        boomFile,
        `const circular = { fn: () => 1, sym: Symbol("x") };
circular.self = circular;
throw Object.assign(new Error("boom"), { cause: circular });
export const helper = 1;
`,
        "utf8",
      );
      const srcIndexUrl = pathToFileURL(path.resolve("src/index.ts")).href;
      const srcRuntimeUrl = pathToFileURL(path.resolve("src/runtime/index.ts")).href;
      const srcUnpluginUrl = pathToFileURL(path.resolve("src/driver/unplugin.ts")).href;

      // Case 1: slice eval throws uncloneable circular cause -> streaming diagnostic sanitized
      const failFile = path.join(tmpDir, "uncloneable.ts");
      await fsp.writeFile(
        failFile,
        `import { s } from ${JSON.stringify(srcIndexUrl)};
import { helper } from "./boom.mjs";
export const X = s.compile(s.literal(helper));
`,
        "utf8",
      );

      // Case 2: mixed static + dynamic file -> non-null InFileTransformResult with diagnostics array
      const mixedFile = path.join(tmpDir, "mixed.ts");
      await fsp.writeFile(
        mixedFile,
        `import { s } from ${JSON.stringify(srcIndexUrl)};
export const Ok = s.compile(s.int());
export function dyn(n: number) { return s.compile(s.number({ min: n })); }
`,
        "utf8",
      );

      const script = `
        import fs from "node:fs/promises";
        const { schemoraVitePlugin } = await import(${JSON.stringify(srcUnpluginUrl)});
        const diags1 = [];
        const plugin1 = schemoraVitePlugin({
          coreImport: ${JSON.stringify(srcIndexUrl)},
          runtimeImport: ${JSON.stringify(srcRuntimeUrl)},
          strictAot: false,
          onDiagnostic: (d) => diags1.push(d),
        });
        const res1 = await plugin1.transform(await fs.readFile(${JSON.stringify(failFile)}, "utf8"), ${JSON.stringify(failFile)});
        const diags2 = [];
        const plugin2 = schemoraVitePlugin({
          coreImport: ${JSON.stringify(srcIndexUrl)},
          runtimeImport: ${JSON.stringify(srcRuntimeUrl)},
          strictAot: false,
          onDiagnostic: (d) => diags2.push(d),
        });
        const res2 = await plugin2.transform(await fs.readFile(${JSON.stringify(mixedFile)}, "utf8"), ${JSON.stringify(mixedFile)});
        console.log(JSON.stringify({
          res1Null: res1 === null,
          diag1Count: diags1.length,
          msg1: diags1[0]?.message ?? "",
          res2HasCode: typeof res2?.code === "string" && res2.code.length > 0,
          diag2Count: diags2.length,
        }));
      `;
      const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script]);
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const parsed = JSON.parse(proc.stdout.toString().trim()) as {
        res1Null: boolean;
        diag1Count: number;
        msg1: string;
        res2HasCode: boolean;
        diag2Count: number;
      };
      expect(parsed.res1Null).toBe(true);
      expect(parsed.diag1Count).toBeGreaterThan(0);
      expect(parsed.msg1).toContain("boom");
      expect(parsed.res2HasCode).toBe(true);
      expect(parsed.diag2Count).toBeGreaterThan(0);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("II-10: Callback throwing boundary (Ref === AOT) + formatPath injectivity & issue conservation", async () => {
    const thrownValues: readonly unknown[] = [
      new Error("err-msg"),
      "raw-string",
      404,
      null,
      undefined,
      Symbol("sym-err"),
      (() => {
        const c: Record<string, unknown> = {};
        c.self = c;
        return c;
      })(),
    ];

    const schemas: Record<string, AnySchema> = {};
    for (let i = 0; i < thrownValues.length; i++) {
      const errVal = thrownValues[i];
      schemas[`ThrowRef_${i}`] = s.int().refine(() => {
        throw errVal;
      }, `ref_${i}`);
      schemas[`ThrowTrans_${i}`] = s.string().transform(s.string(), () => {
        throw errVal;
      });
      schemas[`ThrowDef_${i}`] = s.int().default(() => {
        throw errVal;
      });
      schemas[`ThrowCatch_${i}`] = s.int().catch(() => {
        throw errVal;
      });
    }

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      for (let i = 0; i < thrownValues.length; i++) {
        for (const [prefix, input] of [
          [`ThrowRef_${i}`, 1],
          [`ThrowTrans_${i}`, "a"],
          [`ThrowDef_${i}`, undefined],
          [`ThrowCatch_${i}`, "bad"],
        ] as const) {
          const schema = schemas[prefix]!;
          const rIs = refIs(schema, input);
          const aIs = (mod[`is${prefix}`] as (v: unknown) => boolean)(input);
          expect(aIs, prefix).toBe(rIs);
          const rDec = refDecode(schema, input);
          const aDec = (mod[`decode${prefix}`] as (v: unknown) => Result<unknown>)(input);
          expect(aDec.ok, prefix).toBe(false);
          expect(aDec, prefix).toEqual(rDec);
          if (!aDec.ok) expect(aDec.issues.length).toBeGreaterThan(0);
        }
      }
    } finally {
      await cleanup();
    }

    // formatPath injectivity across distinct tricky paths
    const paths: readonly (readonly (string | number)[])[] = [
      [],
      ["a"],
      ["a", "b"],
      ["a.b"],
      ["a", 0],
      ["a", "0"],
      ["a[0]"],
      ['a"b'],
      ["a b", "c.d", 1],
      ["__proto__", "constructor"],
    ];
    const formatted = paths.map((p) => formatPath(p));
    expect(new Set(formatted).size).toBe(paths.length);

    // flattenIssues & treeifyIssues preserve total issue count across random multi-issue payloads
    const issues: Issue[] = paths.map((p, idx) => ({
      path: [...p],
      code: "custom",
      message: `err_${idx}`,
    }));
    const flat = flattenIssues(issues);
    const flatCount =
      flat.formErrors.length +
      Object.values(flat.fieldErrors).reduce((acc, list) => acc + list.length, 0);
    expect(flatCount).toBe(issues.length);

    const tree = treeifyIssues(issues);
    const countTree = (node: IssueTree): number => {
      let total = node.errors.length;
      if (node.properties) {
        for (const v of Object.values(node.properties)) {
          total += countTree(v);
        }
      }
      if (node.items) {
        for (const v of Object.values(node.items)) {
          total += countTree(v);
        }
      }
      return total;
    };
    expect(countTree(tree)).toBe(issues.length);
  });

  test("II-7: Object combinator algebra (pick/omit/extend/merge/partial/strict idempotence)", () => {
    const Base = s
      .object({
        a: s.int(),
        b: s.string().default("x").trim(),
        c: s.boolean().optional(),
        d: s
          .string()
          .default("y")
          .refine((v) => v.length > 0)
          .readonly(),
      })
      .strict();

    // pick + omit partition keys cleanly
    const picked = Base.pick(["a", "b"]);
    const omitted = Base.omit(["a", "b"]);
    expect(picked.is({ a: 1, b: "ok" })).toBe(true);
    expect(picked.is({ a: 1, b: "ok", c: true })).toBe(false); // preserves strict!
    expect(omitted.is({ d: "z" })).toBe(true);
    expect(omitted.is({ d: "z", a: 1 })).toBe(false);

    // partial(partial(S)) is idempotent and strips nested defaults across wrapper stacks
    const p1 = Base.partial();
    const p2 = p1.partial();
    for (const sample of [{}, { a: 1 }, { b: "  hi  " }, { d: "ok" }, { a: "bad" }, { extra: 1 }]) {
      expect(refDecode(p2, sample)).toEqual(refDecode(p1, sample));
      expect(refIs(p2, sample)).toBe(refIs(p1, sample));
    }
    expect(refDecode(p1, {})).toEqual({ ok: true, value: {} }); // no defaults materialized!

    // merge overrides conflicting keys and inherits explicit policy
    const Over = s.object({ a: s.string(), e: s.int() }, { extraKeys: "passthrough" });
    const merged = Base.merge(Over);
    const mergedInput: unknown = { a: "now-str", b: "ok", d: "z", e: 5, extra: 9 };
    expect(refDecode(merged as AnySchema, mergedInput)).toEqual({
      ok: true,
      value: { a: "now-str", b: "ok", d: "z", e: 5, extra: 9 },
    });
  });
});

// ============================================================================
// Boundary-Value Audit Fixes — Generalized Ref === AOT Regression Properties
// ============================================================================
describe("Boundary-Value Audit Fixes — Generalized Ref === AOT Regression Properties", () => {
  test("Boundary #1: fromJsonSchema $ref into default/examples indexes unevaluated*, nested $ref, recursion, and 2019-09 dialect", async () => {
    const ClosedFromDefault = fromJsonSchema({
      default: {
        type: "object",
        properties: { a: { type: "number" } },
        unevaluatedProperties: false,
      },
      $ref: "#/default",
    });
    const SharedDefWithUneval = fromJsonSchema({
      $defs: { p: { type: "object", properties: { a: { type: "number" } } } },
      default: {
        allOf: [{ $ref: "#/$defs/p" }],
        unevaluatedProperties: false,
      },
      allOf: [{ $ref: "#/$defs/p" }, { $ref: "#/default" }],
    });
    const NestedRefFromExamples = fromJsonSchema({
      $defs: { num: { type: "number" } },
      examples: [{ $ref: "#/$defs/num" }],
      $ref: "#/examples/0",
    });
    const RecursiveInDefault = fromJsonSchema({
      default: {
        type: "object",
        properties: { next: { $ref: "#/default" } },
        unevaluatedProperties: false,
      },
      $ref: "#/default",
    });
    const Draft2019InDefault = fromJsonSchema({
      $schema: "https://json-schema.org/draft/2019-09/schema",
      default: {
        type: "array",
        contains: { type: "number" },
        unevaluatedItems: false,
      },
      $ref: "#/default",
    });

    // Cross-resource $ref into default referencing an embedded $id registered later in allOf
    const ForwardCrossResourceUneval = fromJsonSchema({
      $defs: { a: { properties: { foo: { type: "string" } } } },
      allOf: [
        { $ref: "#/$defs/a" },
        { $ref: "https://example.com/sub#/default/x" },
        { $ref: "#/default/embedded" },
      ],
      default: {
        embedded: {
          $id: "https://example.com/sub",
          default: {
            x: { $ref: "schemora://local/root#/$defs/a", unevaluatedProperties: false },
          },
        },
      },
    });

    // Forward cross-resource $dynamicRef inside embedded $id default must keep root $dynamicAnchor live
    const ForwardCrossResourceDynamic = fromJsonSchema({
      $defs: { rootT: { $dynamicAnchor: "t", type: "string" } },
      allOf: [{ $ref: "https://example.com/sub-dyn#/default/x" }, { $ref: "#/default/embedded" }],
      default: {
        embedded: {
          $id: "https://example.com/sub-dyn",
          default: {
            x: { $dynamicRef: "#t", $defs: { t: { $dynamicAnchor: "t", type: "number" } } },
          },
        },
      },
    });

    const schemas = {
      ClosedFromDefault,
      SharedDefWithUneval,
      NestedRefFromExamples,
      RecursiveInDefault,
      Draft2019InDefault,
      ForwardCrossResourceUneval,
      ForwardCrossResourceDynamic,
    };
    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      const cases: readonly [keyof typeof schemas, unknown, boolean][] = [
        ["ClosedFromDefault", { a: 1 }, true],
        ["ClosedFromDefault", { a: 1, extra: "nope" }, false],
        ["SharedDefWithUneval", { a: 1 }, true],
        ["SharedDefWithUneval", { a: 1, extra: 2 }, false],
        ["NestedRefFromExamples", 42, true],
        ["NestedRefFromExamples", "42", false],
        ["RecursiveInDefault", {}, true],
        ["RecursiveInDefault", { next: {} }, true],
        ["RecursiveInDefault", { next: { extra: 1 } }, false],
        // Draft 2019-09: `contains` does NOT evaluate items, so [1] fails `unevaluatedItems: false`
        ["Draft2019InDefault", [1], false],
        ["ForwardCrossResourceUneval", { foo: "ok" }, true],
        ["ForwardCrossResourceUneval", { foo: "ok", extra: 1 }, false],
        ["ForwardCrossResourceDynamic", "hi", true],
        ["ForwardCrossResourceDynamic", 123, false],
      ];
      for (const [name, input, expected] of cases) {
        expect(refIs(schemas[name], input), `Ref ${name}`).toBe(expected);
        expect((mod[`is${name}`] as (v: unknown) => boolean)(input), `AOT ${name}`).toBe(expected);
      }
    } finally {
      await cleanup();
    }
  });

  test("Boundary #2: encodable intersections never run toJSON() hooks, reject bare Uint8Array/Blob, preserve symbols & stringifyWireDirect across Ref === AOT", async () => {
    const customDirect = s.codec({
      name: "customDirect",
      wire: s.string(),
      domain: s.number(),
      decode: (w) => Number(w),
      encode: (d) => String(d),
      stringifyWireDirect: (d) => JSON.stringify(`DIRECT_${d}`),
    });

    const ToJsonField = s.intersection(s.object({ a: s.int() }), s.object({ toJSON: s.unknown() }));
    const PassthroughBoth = s.intersection(
      s.object({ a: s.int() }).passthrough(),
      s.object({ b: s.string() }).passthrough(),
    );
    const BareBinary = s.intersection(
      s.object({ data: s.uint8Array() }),
      s.object({ id: s.int() }),
    );
    const BareBlob = s.intersection(s.object({ f: s.blob() }), s.object({ id: s.int() }));
    const SymInter = s.intersection(s.object({ sym: s.symbol() }), s.object({ id: s.int() }));
    const DirectCodecInter = s.intersection(
      s.object({ n: customDirect }),
      s.object({ id: s.int() }),
    );
    const schemas = {
      ToJsonField,
      PassthroughBoth,
      BareBinary,
      BareBlob,
      SymInter,
      DirectCodecInter,
    };

    for (const targetEngine of ["bun", "v8"] as const) {
      const { mod, cleanup } = await compileAndLoadAot(schemas, { targetEngine });
      try {
        const payload1 = { a: 1, toJSON: () => ({ hijacked: true }) };
        expect(refValidateStringify(ToJsonField, payload1)).toEqual({
          ok: true,
          value: '{"a":1,"toJSON":null}',
        });
        expect(
          (mod.validateStringifyToJsonField as (v: unknown) => Result<string>)(payload1),
        ).toEqual(refValidateStringify(ToJsonField, payload1));

        const payload2 = { a: 1, b: "ok", toJSON: () => "hijacked" };
        expect(refValidateStringify(PassthroughBoth, payload2)).toEqual({
          ok: true,
          value: '{"a":1,"b":"ok","toJSON":null}',
        });
        expect(
          (mod.validateStringifyPassthroughBoth as (v: unknown) => Result<string>)(payload2),
        ).toEqual(refValidateStringify(PassthroughBoth, payload2));

        const binInput = { data: new Uint8Array([1, 2]), id: 7 };
        const rBin = refValidateStringify(BareBinary, binInput);
        expect(rBin.ok).toBe(false);
        if (!rBin.ok) expect(rBin.issues[0]?.code).toBe("not_encodable");
        expect(
          (mod.validateStringifyBareBinary as (v: unknown) => Result<string>)(binInput),
        ).toEqual(rBin);

        const blobInput = { f: new Blob(["secret"]), id: 7 };
        const rBlob = refValidateStringify(BareBlob, blobInput);
        expect(rBlob.ok).toBe(false);
        if (!rBlob.ok) expect(rBlob.issues[0]?.code).toBe("not_encodable");
        expect(
          (mod.validateStringifyBareBlob as (v: unknown) => Result<string>)(blobInput),
        ).toEqual(rBlob);

        const symInput = { sym: Symbol("x"), id: 1 };
        expect(refValidateStringify(SymInter, symInput)).toEqual({
          ok: true,
          value: '{"sym":null,"id":1}',
        });
        expect((mod.validateStringifySymInter as (v: unknown) => Result<string>)(symInput)).toEqual(
          refValidateStringify(SymInter, symInput),
        );

        const dirInput = { n: 42, id: 1 };
        expect(refValidateStringify(DirectCodecInter, dirInput)).toEqual({
          ok: true,
          value: '{"n":"DIRECT_42","id":1}',
        });
        expect(
          (mod.validateStringifyDirectCodecInter as (v: unknown) => Result<string>)(dirInput),
        ).toEqual(refValidateStringify(DirectCodecInter, dirInput));
      } finally {
        await cleanup();
      }
    }
  });

  test("Boundary #3: emitSchemasModule safely handles ES2022 string export names & prevents comment newline injection", () => {
    const code1 = emitSchemasModule(
      { "user-v1": s.string().refine((x) => x.length > 0) },
      { schemaModuleImport: "./s.ts", ts: true },
    );
    expect(code1).toContain('(typeof _Schemas)["user-v1"]');
    expect(code1).toContain('import { "user-v1" as _src_user_v1 } from "./s.ts";');
    expect(code1).toContain("_extractDeps(_src_user_v1)");
    expect(code1).not.toContain("_Schemas.user-v1");

    const hostile = 'a\nconsole.log("INJECTED")//\u2028alert(1)';
    const code2 = emitSchemasModule(
      { [hostile]: s.string() },
      { schemaModuleImport: "./s.ts", ts: false },
    );
    // Hostile newline / U+2028 must never escape the comment onto a standalone executable line
    expect(
      code2
        .split(/\r?\n|\u2028|\u2029/)
        .some((line) => line.trimStart().startsWith("console.log(")),
    ).toBe(false);
    expect(
      code2.split(/\r?\n|\u2028|\u2029/).some((line) => line.trimStart().startsWith("alert(")),
    ).toBe(false);
  });

  test("Boundary #4: s.templateLiteral handles fractional/negative/Infinity/inverted bounds & arbitrary-length bigint strings without BigInt overflow", () => {
    expect(s.templateLiteral([s.string({ min: 1.5 }), "x", "y"]).is("axy")).toBe(false);
    expect(s.templateLiteral([s.string({ min: 1.5 }), "x", "y"]).is("abxy")).toBe(true);
    expect(s.templateLiteral([s.string({ min: 0.5 }), "x", "y"]).is("xy")).toBe(false);
    expect(s.templateLiteral([s.string({ min: 0.5 }), "x", "y"]).is("axy")).toBe(true);
    expect(
      s
        .templateLiteral([s.union([s.literal(""), s.literal("a")]), s.string({ max: 2.5 }), "x"])
        .is("abcx"),
    ).toBe(true);
    expect(s.templateLiteral([s.string({ min: 5, max: 2 }), "x"]).is("abx")).toBe(false);
    expect(s.templateLiteral([s.string({ min: Infinity }), "x"]).is("abx")).toBe(false);
    expect(s.templateLiteral([s.string({ max: -1 }), "x"]).is("x")).toBe(false);
    expect(templatePartSource({ min: 0, max: Number.NaN })).toBe("(?!)");
    expect(templatePartSource({ min: Number.NaN, max: 5 })).toBe("(?!)");

    // Exported JSON Schema regexes must compile cleanly under Unicode `/u` mode
    for (const tmpl of [
      s.templateLiteral([s.string({ min: -1 }), "x"]),
      s.templateLiteral([s.string({ min: 1.5, max: 2.5 }), "x"]),
      s.templateLiteral([s.string({ max: Infinity }), "x"]),
      s.templateLiteral([s.string({ min: 5, max: 2 }), "x"]),
      s.templateLiteral([s.string({ min: Infinity }), "x"]),
    ]) {
      expect(() => fromJsonSchema(toJsonSchema(tmpl))).not.toThrow();
    }

    // Exact decimal-to-BigInt comparison works without ever calling BigInt(value)
    const hugePos = "9".repeat(500_000);
    const hugeNeg = "-" + hugePos;
    expect(s.templateLiteral(["id_", s.bigint({ max: 10n })]).is(`id_${hugePos}`)).toBe(false);
    expect(s.templateLiteral(["id_", s.bigint({ min: 0n })]).is(`id_${hugePos}`)).toBe(true);
    expect(s.templateLiteral(["id_", s.bigint({ min: 0n })]).is(`id_${hugeNeg}`)).toBe(false);
    expect(s.templateLiteral(["id_", s.bigint({ min: -5n, max: 5n })]).is("id_-000")).toBe(true);
    expect(s.templateLiteral(["id_", s.bigint({ min: -5n, max: 5n })]).is("id_-006")).toBe(false);
    expect(s.templateLiteral(["id_", s.bigint({ min: -5n, max: 5n })]).is("id_-005")).toBe(true);
  });

  test("Boundary #5: deepEqual preserves symmetry with non-enumerable own keys and distinguishes URL/Error/TypedArray/ArrayBuffer/opaque built-ins", async () => {
    const a = { x: 1 };
    const b = Object.defineProperty({ y: 2 }, "x", { value: 1, enumerable: false });
    expect(deepEqual(a, b)).toBe(false);
    expect(deepEqual(b, a)).toBe(false);

    const Arr = s.array(s.object({}).passthrough(), { unique: true });
    const UrlArr = s.array(s.instanceOf(URL), { unique: true });
    const UnkArr = s.array(s.unknown(), { unique: true });
    const { mod, cleanup } = await compileAndLoadAot({ Arr, UrlArr, UnkArr });
    try {
      expect(Arr.is([a, b])).toBe(true);
      expect(Arr.is([b, a])).toBe(true);
      expect(Arr.decode([a, b]).ok).toBe(true);
      expect((mod.isArr as (v: unknown) => boolean)([a, b])).toBe(true);
      expect((mod.isArr as (v: unknown) => boolean)([b, a])).toBe(true);

      const distinctUrls = [new URL("https://a.example"), new URL("https://b.example")];
      const sameUrls = [new URL("https://a.example"), new URL("https://a.example")];
      expect(UrlArr.is(distinctUrls)).toBe(true);
      expect(UrlArr.is(sameUrls)).toBe(false);
      expect((mod.isUrlArr as (v: unknown) => boolean)(distinctUrls)).toBe(true);
      expect((mod.isUrlArr as (v: unknown) => boolean)(sameUrls)).toBe(false);

      expect(UnkArr.is([{}, new Error("boom")])).toBe(true);
      expect(UnkArr.is([new Error("a"), new Error("b")])).toBe(true);
      expect(UnkArr.is([new Error("a"), new Error("a")])).toBe(false);
      expect(UnkArr.is([new Int32Array([1]), { "0": 1 }])).toBe(true);
      expect(UnkArr.is([new Int32Array([1]), new Uint32Array([1])])).toBe(true);
      expect(UnkArr.is([new Int32Array([1]), new Int32Array([1])])).toBe(false);
      expect(UnkArr.is([new ArrayBuffer(4), {}])).toBe(true);
      expect(UnkArr.is([new WeakMap(), new WeakMap()])).toBe(true);
      expect(deepEqual(new Float32Array([NaN]), new Float32Array([NaN]))).toBe(true);
      expect(deepEqual({ a: 1 }, Object.assign(Object.create(null), { a: 1 }))).toBe(true);
      expect(
        deepEqual(
          new AggregateError([new Error("a")], "m"),
          new AggregateError([new Error("b")], "m"),
        ),
      ).toBe(false);
      expect(
        deepEqual(
          new AggregateError([new Error("a")], "m"),
          new AggregateError([new Error("a")], "m"),
        ),
      ).toBe(true);
      expect(deepEqual(new SharedArrayBuffer(4), new SharedArrayBuffer(8))).toBe(false);
      expect(deepEqual(new SharedArrayBuffer(4), new SharedArrayBuffer(4))).toBe(true);
      expect(deepEqual(new URLSearchParams("a=1"), new URLSearchParams("b=2"))).toBe(false);
      expect(deepEqual(new URLSearchParams("a=1"), new URLSearchParams("a=1"))).toBe(true);
      expect(deepEqual(new Number(1), new Number(2))).toBe(false);
      expect(deepEqual(new Number(NaN), new Number(NaN))).toBe(true);
      expect(deepEqual(new Boolean(true), new Boolean(false))).toBe(false);
      expect(deepEqual(Object(1n), Object(2n))).toBe(false);
      expect(deepEqual(Object(Symbol("a")), Object(Symbol("b")))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("Boundary #6: AOT hot/cold codegen and fast-plan wrap BigInt decoding in try/catch", () => {
    const bigSchema = s.codec.bigintString();
    const coerceSchema = s.coerce.bigint();
    const bigMod = emitSchemaModule(bigSchema, { name: "BigStr" });
    const coerceMod = emitSchemaModule(coerceSchema, { name: "CoerceBig" });

    // Both hot decode and cold diagnostic paths must guard BigInt decode against overflow throws
    const bigDecIdx = bigMod.code.indexOf("function _BigStr_dec_root");
    const bigColdIdx = bigMod.code.indexOf("function _BigStr_cold_root");
    expect(bigDecIdx).toBeGreaterThanOrEqual(0);
    expect(bigColdIdx).toBeGreaterThan(bigDecIdx);
    expect(bigMod.code.slice(bigDecIdx, bigColdIdx)).toContain("try {");
    expect(bigMod.code.slice(bigColdIdx)).toContain("try {");

    const coerceDecIdx = coerceMod.code.indexOf("function _CoerceBig_dec_root");
    const coerceColdIdx = coerceMod.code.indexOf("function _CoerceBig_cold_root");
    expect(coerceDecIdx).toBeGreaterThanOrEqual(0);
    expect(coerceColdIdx).toBeGreaterThan(coerceDecIdx);
    expect(coerceMod.code.slice(coerceDecIdx, coerceColdIdx)).toContain("try {");
    expect(coerceMod.code.slice(coerceColdIdx)).toContain("try {");

    // Fast-plan compiled decoder for bigintString handles normal and invalid inputs cleanly
    const fastBig = compileFastDecode(bigSchema.__ir);
    expect(fastBig).not.toBeNull();
    expect(fastBig?.("42")).toBe(42n);
    expect(typeof fastBig?.("not-a-bigint")).toBe("symbol");
  });

  test("Boundary #7: driver lexer handles // comments & statement-header parens before regexes, and in-file AOT handles trailing // comments", async () => {
    const cases = [
      {
        name: "trailing // comment in compile arg",
        src: `import { s } from "./src/index.ts";
export const U = s.compile(
  s.object({ name: s.string().refine((v) => v.length > 0) }) // user schema
);`,
      },
      {
        name: "trailing // comment in options arg",
        src: `import { s } from "./src/index.ts";
export const U = s.compile(
  s.object({ name: s.string() }),
  { methods: ["is", "decode"] } // slim methods
);`,
      },
      {
        name: "// comment before regex with quote",
        src: `import { s } from "./src/index.ts";
const q =
  // match quote
  /"/;
export const U = s.compile(s.object({ name: s.string() }));`,
      },
      {
        name: "// comment before regex with brace",
        src: `import { s } from "./src/index.ts";
const q =
  // match open brace
  /{/;
export const U = s.compile(s.object({ name: s.string() }));`,
      },
      {
        name: "// comment ending with */ before regex",
        src: `import { s } from "./src/index.ts";
const a = 1; // comment */
const q = /"/;
export const U = s.compile(s.object({ name: s.string() }));`,
      },
      {
        name: "if (...) followed by regex with quote",
        src: `import { s } from "./src/index.ts";
function f(x: string) { if (x) /"/.test(x); }
export const U = s.compile(s.object({ name: s.string() }));`,
      },
      {
        name: "trailing // comment in schema arg followed by options identifier",
        src: `import { s } from "./src/index.ts";
const OPTS = { methods: ["is"] as const };
export const U = s.compile(
  s.object({ a: s.int() }) // schema comment
  , OPTS
);`,
      },
      {
        name: "member-access keyword division cfg.in / 2 and cfg.of / 2",
        src: `import { s } from "./src/index.ts";
const cfg = { in: 10, of: 4 };
export const U = s.compile(s.number().refine((x) => x > (cfg.in / 2) + cfg.of / 2));`,
      },
      {
        name: "string containing /* before // note */ and regex",
        src: `import { s } from "./src/index.ts";
const marker = "/*";
const x = 1 + // note */
/"/.source.length;
export const U = s.compile(s.object({ a: s.int() }));`,
      },
      {
        name: "regex containing single quote before // comment and regex",
        src: `import { s } from "./src/index.ts";
const a = /'/.test("x") ? // comment
/"/ : /y/;
export const U = s.compile(s.object({ a: s.int() }));`,
      },
      {
        name: "postfix ++ division does not start regex",
        src: `import { s } from "./src/index.ts";
let a = 10, b = 2;
const r = a++ / b;
const msg = "hello";
export const U = s.compile(s.object({ name: s.string() }));`,
      },
    ] as const;

    for (const c of cases) {
      const res = await transformInFileCompile(c.src, path.resolve("__boundary_virt.ts"), {
        coreImport: "./src/index.ts",
        strictAot: true,
      });
      expect(res, c.name).not.toBeNull();
      expect(res?.compiledCount, c.name).toBe(1);
    }

    // Division after grouping paren must NOT be treated as regex
    const divSrc = `import { s } from "schemora";
const v = (1 + 2) / 3; const w = (4 + 5) / 6;
export const U = s.compile(s.object({ a: s.int() }));`;
    const facts = moduleFacts(divSrc);
    const bindings = detectCompileBindings(facts.imports, process.cwd());
    expect(findCompileCalls(divSrc, bindings).length).toBe(1);

    // decl-scan preserves newline before semicolon when trailing // comment is present
    const declSrc = `const A = s.string() // note\nconst B = A\n`;
    const df = moduleFacts(declSrc);
    const { decls } = extractTopLevelDecls(declSrc, df.imports, df.writes, []);
    expect(decls.get("A")?.code).toBe("const A = s.string() // note\n;");
  });

  test("Boundary #8: I40 shared depth-27 binary DAG stays linear in auditSchema(llm+strict) and bounded in irToTsType", () => {
    let graph: AnySchema = s.int().describe("leaf");
    for (let i = 0; i < 27; i++) {
      graph = s.object({ left: graph, right: graph }, { extraKeys: "reject" }).describe("node");
    }
    const t0 = performance.now();
    const report = auditSchema(graph, { llm: true, requireExplicitExtraKeys: true });
    const t1 = performance.now();
    expect(report.ok).toBe(true);
    expect(report.findings.length).toBe(0);
    expect(t1 - t0).toBeLessThan(500);

    // Dirty shared child still produces per-path findings
    const dirtyLeaf = s.object({ v: s.int() }); // implicit strip + missing description
    const dirtyRoot = s
      .object({ left: dirtyLeaf, right: dirtyLeaf }, { extraKeys: "reject" })
      .describe("root");
    const dirtyReport = auditSchema(dirtyRoot, { llm: true, requireExplicitExtraKeys: true });
    const stripPaths = dirtyReport.findings
      .filter((f) => f.code === "implicit_strip")
      .map((f) => f.path);
    expect(stripPaths).toEqual(["left", "right"]);

    // irToTsType stays bounded instead of OOMing on a depth-27 binary DAG
    const t2 = performance.now();
    const tsOut = irToTsType(graph.__ir, "out");
    const t3 = performance.now();
    expect(tsOut).toBe("unknown");
    expect(t3 - t2).toBeLessThan(200);

    // Clean DAG wrapped inside s.recursive(...) also stays linear in auditSchema
    const recGraph = s.recursive(() => graph);
    const t4 = performance.now();
    const recReport = auditSchema(recGraph, { llm: true, requireExplicitExtraKeys: true });
    const t5 = performance.now();
    expect(recReport.ok).toBe(true);
    expect(recReport.findings.length).toBe(0);
    expect(t5 - t4).toBeLessThan(500);

    // Deeply shared record-key union DAG inside s.recursive(...) stays linear in irToTsType
    let keyDag: Schema<"a"> = s.literal("a");
    for (let i = 0; i < 27; i++) {
      keyDag = s.union([keyDag, keyDag]);
    }
    const recKeyGraph = s.recursive(() => s.record(keyDag, s.string()));
    const t6 = performance.now();
    const recTsOut = irToTsType(recKeyGraph.__ir, "out");
    const t7 = performance.now();
    expect(recTsOut).toBe("unknown");
    expect(t7 - t6).toBeLessThan(200);
  });

  test("Boundary #9: validateNumberBounds rejects ±Infinity and out-of-range safeInt; toJsonSchema serializes bigint examples & finite bounds cleanly", () => {
    const unsatisfiable = [
      s.number({ min: Infinity }),
      s.number({ max: -Infinity }),
      s.number({ exclusiveMin: Infinity, finite: false }),
      s.number({ exclusiveMax: -Infinity, finite: false }),
      s.int({ min: Infinity, max: Infinity }),
      s.int({ min: Infinity, max: Infinity, finite: false }),
      s.safeInt({ min: 1e20 }),
      s.safeInt({ max: -1e20 }),
      s.safeInt({ exclusiveMin: Number.MAX_SAFE_INTEGER }),
      s.safeInt({ exclusiveMax: Number.MIN_SAFE_INTEGER }),
      s.int({ exclusiveMin: 9007199254740992, exclusiveMax: 9007199254740994 }),
      s.int({ exclusiveMin: Number.MAX_VALUE }),
      s.int({ exclusiveMax: -Number.MAX_VALUE }),
      s.number({ exclusiveMin: Number.MAX_VALUE }),
      s.number({ exclusiveMax: -Number.MAX_VALUE }),
      s.number({ exclusiveMin: 0, exclusiveMax: Number.MIN_VALUE }),
      s.number({ exclusiveMin: Number.MAX_VALUE, exclusiveMax: Infinity, finite: false }),
    ];
    for (const schema of unsatisfiable) {
      expect(() => analyzeSchema(schema)).toThrow(SchemaCompileError);
    }
    // Non-finite number allowing Infinity stays satisfiable
    expect(() =>
      analyzeSchema(s.number({ min: Infinity, max: Infinity, finite: false })),
    ).not.toThrow();
    expect(() =>
      analyzeSchema(s.number({ exclusiveMin: Number.MAX_VALUE, finite: false })),
    ).not.toThrow();

    // JSON Schema export never produces unserializable BigInt or Infinity -> null
    const bigMeta = s
      .bigint({ min: 10n ** 400n })
      .default(10n ** 400n)
      .meta({ examples: [1n, 10n ** 400n] });
    const js = toJsonSchema(bigMeta);
    expect(() => JSON.stringify(js)).not.toThrow();
    expect(js.minimum).toBeUndefined();
    expect(js.examples).toEqual([1, (10n ** 400n).toString()]);
    expect(toJsonSchema(s.literal(10n ** 400n)).const).toBe((10n ** 400n).toString());
    expect(toJsonSchema(s.number({ multipleOf: 0 })).multipleOf).toBeUndefined();
  });

  test("Boundary #10: fromJsonSchema rejects invalid-typed core keywords instead of silently widening", () => {
    for (const invalid of [
      { type: 123 },
      { type: [] },
      { type: [123] },
      { properties: "abc" },
      { patternProperties: [] },
      { required: "a" },
      { required: [1] },
      { additionalProperties: 42 },
      { minLength: "2" },
      { minimum: "5" },
      { uniqueItems: "yes" },
      { type: "array", prefixItems: "not-an-array" },
    ]) {
      expect(() => fromJsonSchema(invalid)).toThrow(UnsupportedJsonSchemaError);
    }
    expect(() =>
      fromJsonSchema({ type: "string", minLength: Number.NaN }, { unicodeCodePointLength: true }),
    ).toThrow(RangeError);
  });

  test("Boundary #11: tsconfig-paths expandConfigDir preserves $$ and $& in project directory paths", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-a$$b-$&-"));
    try {
      await fsp.writeFile(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: "${configDir}/src",
            paths: { "@app/*": ["${configDir}/src/*"] },
          },
        }),
      );
      const loaded = loadTsConfigPathsSync(dir);
      expect(loaded?.baseUrl).toBe(path.join(dir, "src"));
      expect(loaded?.paths[0]?.targets).toEqual([`${dir}/src/*`]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  test("Boundary #12: s.codec.isoDateTime() reports invalid_string on RFC 3339 leap second :60 across Ref === AOT while s.isoDateTime() accepts it", async () => {
    const leap = "2024-06-30T23:59:60Z";
    expect(s.isoDateTime().is(leap)).toBe(true);

    const Iso = s.codec.isoDateTime();
    const IsoCustomMsg = s.codec.isoDateTime({ message: "bad timestamp" });
    const { mod, cleanup } = await compileAndLoadAot({ Iso, IsoCustomMsg });
    try {
      const r1 = Iso.decode(leap);
      expect(r1).toEqual({
        ok: false,
        issues: [{ path: [], code: "invalid_string", expected: "iso-datetime" }],
      });
      expect((mod.decodeIso as (v: unknown) => Result<Date>)(leap)).toEqual(r1);

      const r2 = IsoCustomMsg.decode(leap);
      expect(r2).toEqual({
        ok: false,
        issues: [
          { path: [], code: "invalid_string", expected: "iso-datetime", message: "bad timestamp" },
        ],
      });
      expect((mod.decodeIsoCustomMsg as (v: unknown) => Result<Date>)(leap)).toEqual(r2);
    } finally {
      await cleanup();
    }
  });

  test("Boundary #13: asyncSchema(source).decode returns a rejected Promise on synchronous source.decode throws", async () => {
    const throwingSource = {
      decode(): Result<string> {
        throw new Error("sync boom");
      },
      "~standard": {
        version: 1 as const,
        vendor: "schemora" as const,
        validate() {
          throw new Error("sync boom");
        },
      },
    };
    const wrapped = asyncSchema(throwingSource);
    const p1 = wrapped.decode("x");
    expect(p1).toBeInstanceOf(Promise);
    await expect(p1).rejects.toThrow("sync boom");

    const p2 = wrapped.refine(() => true).decode("x");
    expect(p2).toBeInstanceOf(Promise);
    await expect(p2).rejects.toThrow("sync boom");

    // Non-Error synchronous throws must preserve the exact thrown rejection reason
    const sentinel = { tag: "ABORT" };
    const throwingNonError = {
      decode(): Result<string> {
        throw sentinel as unknown as Error;
      },
      "~standard": {
        version: 1 as const,
        vendor: "schemora" as const,
        validate() {
          throw sentinel as unknown as Error;
        },
      },
    };
    const p3 = asyncSchema(throwingNonError).decode("x");
    expect(p3).toBeInstanceOf(Promise);
    let caught: unknown;
    try {
      await p3;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(sentinel);
  });

  test("Boundary #14: SchemaResources.index() rolls back atomically on error and guards cyclic relative $id schemas", () => {
    // 1. Failed index() triggered via $ref into `default` during constructor fixpoint must NOT
    // poison `indexed` or allow compilation to silently succeed / drop `unevaluatedProperties: false`.
    for (const badTarget of [
      {
        $anchor: "123invalid",
        properties: { a: { type: "string" } },
        unevaluatedProperties: false,
      },
      { $dynamicAnchor: "9bad", unevaluatedProperties: false },
      { $recursiveAnchor: "not-bool" as unknown as boolean, unevaluatedProperties: false },
      {
        $id: "https://example.com/sub.json",
        $defs: {
          a: { $id: "https://example.com/dup.json", type: "string" },
          b: { $id: "https://example.com/dup.json", type: "number" },
        },
        unevaluatedProperties: false,
      },
    ]) {
      const doc = { $ref: "#/default/bad", default: { bad: badTarget } };
      // Constructor catches bad ref during fixpoint; rollback must ensure tracksEvaluation is clean
      // and subsequent resolve() STILL throws every single time (no cached poisoned node).
      const res = new SchemaResources(doc);
      expect(res.tracksEvaluation).toBe(false);
      expect(() => res.targets(res.root as Record<string, unknown>, new Map())).toThrow(
        UnsupportedJsonSchemaError,
      );
      expect(() => res.targets(res.root as Record<string, unknown>, new Map())).toThrow(
        UnsupportedJsonSchemaError,
      );
      expect(() => fromJsonSchema(doc)).toThrow(UnsupportedJsonSchemaError);
    }

    // 2. Unreachable invalid annotation inside `default` must NOT break valid siblings, and valid target preserves unevaluatedProperties
    const validSibling = fromJsonSchema({
      $ref: "#/default/good",
      default: {
        bad: { $anchor: "123invalid" },
        good: {
          type: "object",
          properties: { a: { type: "string" } },
          unevaluatedProperties: false,
        },
      },
    });
    expect(validSibling.is({ a: "ok" })).toBe(true);
    expect(validSibling.is({ a: "ok", extra: 1 })).toBe(false);

    // 3. Cyclic JS schema object with growing relative $id ("sub/") must throw UnsupportedJsonSchemaError (no stack overflow),
    // while same-base cyclic object ("a.json") still resolves cleanly to a recursive schema.
    const cyclicGrowing: Record<string, unknown> = { $id: "sub/", type: "object" };
    cyclicGrowing.properties = { self: cyclicGrowing };
    expect(() => fromJsonSchema(cyclicGrowing)).toThrow(UnsupportedJsonSchemaError);

    const cyclicSameBase: Record<string, unknown> = { $id: "a.json", type: "object" };
    cyclicSameBase.properties = { self: cyclicSameBase };
    const compiledSameBase = fromJsonSchema(cyclicSameBase);
    expect(compiledSameBase.is({ self: {} })).toBe(true);
    expect(compiledSameBase.is({ self: 123 })).toBe(false);
  });

  test("Boundary #15: deepEqual & uniqueItems handle detached ArrayBuffer/views, resized-OOB DataView, and fake built-in prototypes across Ref === AOT", async () => {
    // 1. Detached ArrayBuffer & views (ES2024 transfer)
    const transferAb = (ab: ArrayBuffer): ArrayBuffer =>
      (ab as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
    const ab1 = new ArrayBuffer(4);
    const u8Det1 = new Uint8Array(ab1);
    const dvDet1 = new DataView(ab1);
    transferAb(ab1);

    const ab2 = new ArrayBuffer(8);
    const u8Det2 = new Uint8Array(ab2);
    const dvDet2 = new DataView(ab2);
    transferAb(ab2);

    const liveEmptyAb = new ArrayBuffer(0);
    const liveEmptyU8 = new Uint8Array(0);
    const liveEmptyDv = new DataView(new ArrayBuffer(0));

    expect(deepEqual(ab1, ab1)).toBe(true);
    expect(deepEqual(ab1, ab2)).toBe(true);
    expect(deepEqual(ab1, liveEmptyAb)).toBe(false);
    expect(deepEqual(liveEmptyAb, ab1)).toBe(false);

    expect(deepEqual(u8Det1, u8Det2)).toBe(true);
    expect(deepEqual(u8Det1, liveEmptyU8)).toBe(false);
    expect(deepEqual(liveEmptyU8, u8Det1)).toBe(false);

    expect(deepEqual(dvDet1, dvDet2)).toBe(true);
    expect(deepEqual(dvDet1, liveEmptyDv)).toBe(false);
    expect(deepEqual(liveEmptyDv, dvDet1)).toBe(false);

    // 2. Resized out-of-bounds DataView (throws TypeError on .byteLength access)
    const rab1 = new ArrayBuffer(16, { maxByteLength: 32 });
    const oobDv1 = new DataView(rab1, 8, 8);
    rab1.resize(4);
    const rab2 = new ArrayBuffer(16, { maxByteLength: 32 });
    const oobDv2 = new DataView(rab2, 8, 8);
    rab2.resize(4);
    expect(deepEqual(oobDv1, oobDv2)).toBe(true);
    expect(deepEqual(oobDv1, liveEmptyDv)).toBe(false);
    expect(deepEqual(liveEmptyDv, oobDv1)).toBe(false);
    // Detached DataView vs live resized-OOB DataView must NOT conflate
    expect(deepEqual(dvDet1, oobDv1)).toBe(false);
    expect(deepEqual(oobDv1, dvDet1)).toBe(false);

    // Forged prototype DataView (`Object.setPrototypeOf(dv, Uint8Array.prototype)`) must still compare real bytes & not bypass mergeIntersect
    const fakeDv1: unknown = Object.setPrototypeOf(
      new DataView(new ArrayBuffer(4)),
      Uint8Array.prototype,
    );
    const fakeDv2: unknown = Object.setPrototypeOf(
      new DataView(new ArrayBuffer(8)),
      Uint8Array.prototype,
    );
    expect(deepEqual(fakeDv1, fakeDv2)).toBe(false);
    expect(mergeIntersect(fakeDv1, fakeDv2).ok).toBe(false);
    // Invalid Date reflexivity in mergeIntersect stays intact
    expect(mergeIntersect(new Date(Number.NaN), new Date(Number.NaN)).ok).toBe(true);

    // 3. Object.create(BuiltIn.prototype) fakes must never throw and must preserve symmetry/reflexivity
    const fakeOf = (proto: object): object => Object.create(proto) as object;
    const fakePairs: [object, object][] = [
      [fakeOf(Date.prototype), new Date(0)],
      [fakeOf(RegExp.prototype), /abc/g],
      [fakeOf(ArrayBuffer.prototype), new ArrayBuffer(0)],
      [fakeOf(Map.prototype), new Map()],
      [fakeOf(Set.prototype), new Set()],
      [fakeOf(Blob.prototype), new Blob(["x"])],
      [fakeOf(URL.prototype), new URL("https://example.com/")],
      [fakeOf(URLSearchParams.prototype), new URLSearchParams("a=1")],
      [fakeOf(Number.prototype), new Number(1)],
      [fakeOf(String.prototype), new String("a")],
      [fakeOf(Boolean.prototype), new Boolean(true)],
      [fakeOf(BigInt.prototype), Object(1n) as object],
      [fakeOf(Symbol.prototype), Object(Symbol("s")) as object],
    ];
    for (const [fake, real] of fakePairs) {
      expect(deepEqual(fake, fake)).toBe(true);
      expect(deepEqual(fake, real)).toBe(false);
      expect(deepEqual(real, fake)).toBe(false);
    }

    // 4. End-to-end unique across Ref === AOT
    const UniqueAny = s.array(s.unknown(), { unique: true });
    const { mod, cleanup } = await compileAndLoadAot({ UniqueAny });
    try {
      const aotIs = mod.isUniqueAny as (v: unknown) => boolean;
      const aotDecode = mod.decodeUniqueAny as (v: unknown) => Result<unknown[]>;
      const cases: [unknown[], boolean][] = [
        [[ab1, liveEmptyAb], true],
        [[ab1, ab2], false],
        [[dvDet1, liveEmptyDv], true],
        [[dvDet1, dvDet2], false],
        [[oobDv1, liveEmptyDv], true],
        [[oobDv1, oobDv2], false],
        [[Object.create(Date.prototype), new Date(0)], true],
        [[Object.create(Map.prototype), new Map()], true],
      ];
      for (const [input, expected] of cases) {
        expect(refIs(UniqueAny, input)).toBe(expected);
        expect(UniqueAny.is(input)).toBe(expected);
        expect(aotIs(input)).toBe(expected);
        expect(refDecode(UniqueAny, input).ok).toBe(expected);
        expect(aotDecode(input).ok).toBe(expected);
      }
    } finally {
      await cleanup();
    }
  });

  test("Boundary #16: Built-in brand checks reject Object.create(BuiltIn.prototype) with zero throws across Ref === FastPlan === AOT", async () => {
    class SubDate extends Date {}
    class SubMap<K, V> extends Map<K, V> {}
    class SubSet<T> extends Set<T> {}
    class SubU8 extends Uint8Array {}

    const schemas = {
      DatePlain: s.date(),
      DateBounded: s.date({ min: new Date(0) }),
      MapPlain: s.map(s.string(), s.int()),
      MapBounded: s.map(s.string(), s.int(), { min: 1 }),
      SetPlain: s.set(s.string()),
      SetBounded: s.set(s.string(), { min: 1 }),
      U8Plain: s.uint8Array(),
      U8Bounded: s.uint8Array({ min: 1 }),
      BlobPlain: s.blob(),
      BlobBounded: s.blob({ maxSize: 10 }),
      FilePlain: s.file(),
      FileBounded: s.file({ maxSize: 10 }),
      CoerceDate: s.coerce.date(),
      IsoDt: s.codec.isoDateTime(),
      IsoDate: s.codec.isoDate(),
    };

    const fakeOf = (proto: object): object => Object.create(proto) as object;
    const withOwnProps = (proto: object, props: Record<string, unknown>): object => {
      const obj = Object.create(proto) as object;
      for (const [k, v] of Object.entries(props)) {
        Object.defineProperty(obj, k, { value: v, configurable: true, enumerable: true });
      }
      return obj;
    };
    const fakes = {
      date: fakeOf(Date.prototype),
      dateShadow: withOwnProps(Date.prototype, { getTime: () => 1000 }),
      map: fakeOf(Map.prototype),
      mapShadow: withOwnProps(Map.prototype, { size: 1 }),
      set: fakeOf(Set.prototype),
      setShadow: withOwnProps(Set.prototype, { size: 1 }),
      u8: fakeOf(Uint8Array.prototype),
      u8Shadow: withOwnProps(Uint8Array.prototype, { byteLength: 4 }),
      blob: fakeOf(Blob.prototype),
      blobShadow: withOwnProps(Blob.prototype, { size: 2, type: "text/plain" }),
      file: fakeOf(File.prototype),
      fileShadow: withOwnProps(File.prototype, { size: 2, name: "a.txt", type: "text/plain" }),
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      const checkCase = (
        name: keyof typeof schemas,
        input: unknown,
        expectedIs: boolean,
        expectedDecodeOk: boolean = expectedIs,
      ) => {
        const schema = schemas[name];
        const aotIs = mod[`is${name}`] as (v: unknown) => boolean;
        const aotDecode = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        expect(refIs(schema, input), `refIs ${name}`).toBe(expectedIs);
        expect(schema.is(input), `fastIs ${name}`).toBe(expectedIs);
        expect(aotIs(input), `aotIs ${name}`).toBe(expectedIs);

        const refDec = refDecode(schema, input);
        const fastDec = schema.decode(input);
        const aotDec = aotDecode(input);
        expect(refDec.ok, `refDecode ${name}`).toBe(expectedDecodeOk);
        expect(fastDec.ok, `fastDecode ${name}`).toBe(expectedDecodeOk);
        expect(aotDec.ok, `aotDecode ${name}`).toBe(expectedDecodeOk);
        if (!expectedDecodeOk && !refDec.ok && !fastDec.ok && !aotDec.ok) {
          expect(fastDec.issues, `fast issues ${name}`).toEqual(refDec.issues);
          expect(aotDec.issues, `aot issues ${name}`).toEqual(refDec.issues);
        }
      };

      // Every fake prototype object is cleanly rejected across all 3 engines
      for (const fake of [fakes.date, fakes.dateShadow]) {
        checkCase("DatePlain", fake, false);
        checkCase("DateBounded", fake, false);
        checkCase("CoerceDate", fake, false, false);
        checkCase("IsoDt", fake, false, false);
        checkCase("IsoDate", fake, false, false);
        // encode() must also reject fake Date without throwing
        for (const codecName of ["CoerceDate", "IsoDt", "IsoDate"] as const) {
          const fakeDate = fake as Date;
          const rRef = refEncode(schemas[codecName], fakeDate);
          const rFast = schemas[codecName].encode(fakeDate);
          const rAot = (mod[`encode${codecName}`] as (v: unknown) => Result<unknown>)(fakeDate);
          expect(rRef.ok).toBe(false);
          expect(rFast.ok).toBe(false);
          expect(rAot.ok).toBe(false);
          if (!rRef.ok && !rFast.ok && !rAot.ok) {
            expect(rFast.issues).toEqual(rRef.issues);
            expect(rAot.issues).toEqual(rRef.issues);
          }
        }
      }
      for (const fake of [fakes.map, fakes.mapShadow]) {
        checkCase("MapPlain", fake, false);
        checkCase("MapBounded", fake, false);
      }
      for (const fake of [fakes.set, fakes.setShadow]) {
        checkCase("SetPlain", fake, false);
        checkCase("SetBounded", fake, false);
      }
      for (const fake of [fakes.u8, fakes.u8Shadow]) {
        checkCase("U8Plain", fake, false);
        checkCase("U8Bounded", fake, false);
      }
      for (const fake of [fakes.blob, fakes.blobShadow]) {
        checkCase("BlobPlain", fake, false);
        checkCase("BlobBounded", fake, false);
      }
      for (const fake of [fakes.file, fakes.fileShadow]) {
        checkCase("FilePlain", fake, false);
        checkCase("FileBounded", fake, false);
      }

      // Valid built-ins and real ES6 subclasses remain accepted
      checkCase("DatePlain", new SubDate(1000), true);
      checkCase("DateBounded", new SubDate(1000), true);
      checkCase("CoerceDate", new SubDate(1000), true, true);
      checkCase("MapPlain", new SubMap([["k", 1]]), true);
      checkCase("MapBounded", new SubMap([["k", 1]]), true);
      checkCase("SetPlain", new SubSet(["a"]), true);
      checkCase("SetBounded", new SubSet(["a"]), true);
      checkCase("U8Plain", new SubU8([1, 2]), true);
      checkCase("U8Bounded", new SubU8([1, 2]), true);
      checkCase("BlobPlain", new Blob(["hi"]), true);
      checkCase("BlobBounded", new Blob(["hi"]), true);
      checkCase("FilePlain", new File(["hi"], "hi.txt"), true);
      checkCase("FileBounded", new File(["hi"], "hi.txt"), true);
    } finally {
      await cleanup();
    }
  });

  test("Boundary #17: record decode/encode safely rejects non-stringifiable transformed keys across Ref === FastPlan === AOT", async () => {
    const nullProtoKey = s
      .string()
      .transform(s.unknown(), () => Object.create(null)) as unknown as Schema<string, string>;
    const throwingKey = s.string().transform(s.unknown(), () => ({
      toString() {
        throw new Error("toString boom");
      },
    })) as unknown as Schema<string, string>;
    const badEncodeCodecKey = s.codec({
      name: "BadEncodeKey",
      wire: s.string(),
      domain: s.string(),
      decode: (wire) => wire,
      encode: () => Object.create(null) as unknown as string,
    });
    const goodObjKey = s
      .string()
      .transform(s.unknown(), (k) => ({ toString: () => `k_${k}` })) as unknown as Schema<
      string,
      string
    >;

    const schemas = {
      RecNullProto: s.record(nullProtoKey, s.int()),
      RecThrow: s.record(throwingKey, s.int()),
      RecCodec: s.record(badEncodeCodecKey, s.int()),
      RecGood: s.record(goodObjKey, s.int()),
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      for (const name of ["RecNullProto", "RecThrow"] as const) {
        const schema = schemas[name];
        const refRes = refDecode(schema, { a: 1 });
        const fastRes = schema.decode({ a: 1 });
        const aotRes = (mod[`decode${name}`] as (v: unknown) => Result<unknown>)({ a: 1 });
        expect(refRes).toEqual({
          ok: false,
          issues: [{ path: ["a"], code: "invalid_type", expected: "string", received: "object" }],
        });
        expect(fastRes).toEqual(refRes);
        expect(aotRes).toEqual(refRes);
      }

      // Diagnostic parity when BOTH a sibling value fails AND another key fails toRecordKey
      const mixedRef = refDecode(schemas.RecNullProto, { a: "bad", b: 1 });
      const mixedFast = schemas.RecNullProto.decode({ a: "bad", b: 1 });
      const mixedAot = (mod.decodeRecNullProto as (v: unknown) => Result<unknown>)({
        a: "bad",
        b: 1,
      });
      expect(mixedRef).toEqual({
        ok: false,
        issues: [
          { path: ["a"], code: "invalid_type", expected: "number", received: "string" },
          { path: ["b"], code: "invalid_type", expected: "string", received: "object" },
        ],
      });
      expect(mixedFast).toEqual(mixedRef);
      expect(mixedAot).toEqual(mixedRef);

      // Encode failure when key codec returns null-prototype object
      const encRef = refEncode(schemas.RecCodec, { a: 1 });
      const encFast = schemas.RecCodec.encode({ a: 1 });
      const encAot = (mod.encodeRecCodec as (v: unknown) => Result<unknown>)({ a: 1 });
      expect(encRef.ok).toBe(false);
      expect(encFast).toEqual(encRef);
      expect(encAot).toEqual(encRef);

      // Positive control: object with working toString() still stringifies identically
      const goodRef = refDecode(schemas.RecGood, { a: 7 });
      const goodFast = schemas.RecGood.decode({ a: 7 });
      const goodAot = (mod.decodeRecGood as (v: unknown) => Result<unknown>)({ a: 7 });
      expect(goodRef).toEqual({ ok: true, value: { k_a: 7 } });
      expect(goodFast).toEqual(goodRef);
      expect(goodAot).toEqual(goodRef);
    } finally {
      await cleanup();
    }
  });

  test("Boundary #18: rewriteSchemaRootInExpr preserves executable s inside helper calls and .default/.catch slots", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-b18-"));
    try {
      const corePath = path.resolve("dist/index.js");
      const runtimePath = path.resolve("dist/runtime/index.js");
      const schemaPath = path.resolve("dist/schema/index.js");
      const entry = path.join(tmpDir, "app.ts");
      await fsp.writeFile(
        entry,
        `import { s, type AnySchema } from ${JSON.stringify(corePath)};
function makeCheck(inner: AnySchema): (v: unknown) => boolean {
  return (v) => inner.decode(v).ok;
}
export const helperSchema = s.compile(
  s.object({
    x: s.unknown().refine(makeCheck(s.coerce.int()), "int-like"),
    nested: s.unknown().default(s.int()),
  }),
  { methods: ["is", "decode"] },
);
export const pureRefine = s.compile(
  s.object({ n: s.int().refine((n) => n > 0, "pos") }),
  { methods: ["is"] },
);
`,
        "utf8",
      );

      // Verify in-file transform keeps executable `s` inside makeCheck(...) and .default(...)
      const rawSrc = await fsp.readFile(entry, "utf8");
      const transformed = await transformInFileCompile(rawSrc, entry, {
        coreImport: corePath,
        runtimeImport: runtimePath,
        schemaImport: schemaPath,
      });
      expect(transformed).not.toBeNull();
      expect(transformed!.compiledCount).toBe(2);
      expect(transformed!.code).toContain("makeCheck(s.coerce.int())");
      expect(transformed!.code).toContain(".default(s.int())");
      // Pure s-chain still rewrites to internal schema import for tree-shaking
      expect(transformed!.code).toContain(JSON.stringify(schemaPath));

      const outDir = path.join(tmpDir, "out");
      const built = await Bun.build({
        entrypoints: [entry],
        outdir: outDir,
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
      expect(built.success).toBe(true);
      const mod = (await import(pathToFileURL(path.join(outDir, "app.js")).href)) as {
        helperSchema: {
          is: (v: unknown) => boolean;
          decode: (v: unknown) => Result<{ x: unknown; nested: Schema<number> }>;
        };
        pureRefine: { is: (v: unknown) => boolean };
      };
      expect(mod.helperSchema.is({ x: "42", nested: 1 })).toBe(true);
      expect(mod.helperSchema.is({ x: "nope", nested: 1 })).toBe(false);
      const dec = mod.helperSchema.decode({ x: "42" });
      expect(dec.ok).toBe(true);
      if (dec.ok) {
        // Default value is an executable schema from full `s`, NOT non-executable `schemora/internal/schema`
        expect(dec.value.nested.decode(5)).toEqual({ ok: true, value: 5 });
      }
      expect(mod.pureRefine.is({ n: 3 })).toBe(true);
      expect(mod.pureRefine.is({ n: 0 })).toBe(false);

      // Tagged templates (plain & generic) must also preserve executable `s` inside `${...}`
      const bindings = { sNames: new Set(["s"]), namespaceNames: new Set<string>() };
      expect(rewriteSchemaRootInExpr("tag`${s.int()}`", bindings, "__s")).toEqual({
        code: "tag`${s.int()}`",
        rewritten: false,
      });
      expect(rewriteSchemaRootInExpr("tag<string>`${s.int()}`", bindings, "__s")).toEqual({
        code: "tag<string>`${s.int()}`",
        rewritten: false,
      });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Boundary #19: splitTopLevelArgs skips multi-parameter TypeScript generics in s.compile(...) under strictAot", async () => {
    const src = `import { s } from "schemora";
const isDict = (v: unknown): v is Record<string, number> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const Dict = s.compile(
  s.custom<Record<string, number>>(isDict, "Dict"),
  { methods: ["is"] },
);
export const Boxed = s.compile(
  s.map<string, number>(s.string(), s.int()),
  { methods: ["is"] },
);
`;
    const res = await transformInFileCompile(src, path.resolve("virtual-generics.ts"), {
      strictAot: true,
    });
    expect(res).not.toBeNull();
    expect(res!.diagnostics).toEqual([]);
    expect(res!.compiledCount).toBe(2);
    expect(res!.code).not.toContain("validateStringify");

    // Comparison + ternary across comma must NOT merge two arguments into a bogus generic `<...>`
    expect(splitTopLevelArgs("a < b ? s1 : s2, c > (0) ? opts1 : opts2")).toEqual([
      "a < b ? s1 : s2",
      "c > (0) ? opts1 : opts2",
    ]);
    // Genuine TS conditional generic type arg with `extends` still stays intact
    expect(
      splitTopLevelArgs("fn<T extends string ? number : boolean>(x), { methods: ['is'] }"),
    ).toEqual(["fn<T extends string ? number : boolean>(x)", "{ methods: ['is'] }"]);
  });

  test("Boundary #20: moduleFacts tracks mutations inside template literal interpolations and handles CR/LS/PS line comments", async () => {
    const mutatedTpl = `import { s } from "schemora";
const cfg = { min: 1 };
const other = { x: 1 };
const tag = \`prefix-\${(cfg.min = 10)}-suffix\`;
const nested = \`outer-\${\`inner-\${(other.x = 2)}\`}\`;
export const S = s.compile(s.int({ min: cfg.min }));
`;
    const facts = moduleFacts(mutatedTpl);
    expect(facts.writes.has("cfg")).toBe(true);
    expect(facts.writes.has("other")).toBe(true);

    // AOT must refuse to inline stale cfg.min = 1 when mutated inside template interpolation
    const t = await transformInFileCompile(mutatedTpl, path.resolve("virtual-tpl-mut.ts"), {
      strictAot: false,
    });
    expect(t).toBeNull();

    // CR (\r), LS (\u2028), PS (\u2029) terminate // comments and generic-ending lines across lexer & decl-scan
    const declSrc =
      "const a = 1; // c1\rconst b = 2; // c2\u2028const c = 3; // c3\u2029const d = 4;";
    const { decls } = extractTopLevelDecls(declSrc, [], new Set(), []);
    expect([...decls.keys()]).toEqual(["a", "b", "c", "d"]);
    const crGeneric = "const a = make<string, number>\rconst b = 42;\r";
    expect([...extractTopLevelDecls(crGeneric, [], new Set(), []).decls.keys()]).toEqual([
      "a",
      "b",
    ]);

    const commentSource =
      'import { s } from "schemora"; // header\u2028export const X = s.compile(s.int());';
    const mf = moduleFacts(commentSource);
    const calls = findCompileCalls(commentSource, detectCompileBindings(mf.imports, process.cwd()));
    expect(calls.length).toBe(1);

    const lineTermWrites = moduleFacts(
      "const k = { x: 1 }; // note\u2028k.x = 2; // note2\u2029m.y = 3;",
    );
    expect(lineTermWrites.writes.has("k")).toBe(true);
    expect(lineTermWrites.writes.has("m")).toBe(true);

    // Codegen identifier scanner handles // comments terminated by \r, \u2028, \u2029
    expect(
      findUsedIdentifiers(
        ["// c1\rfoo(); // c2\u2028bar(); // c3\u2029baz();"],
        ["foo", "bar", "baz"],
      ),
    ).toEqual(new Set(["foo", "bar", "baz"]));
  });

  test("Boundary #21: mergeIntersect detects sparse array hole conflicts symmetrically across Ref === AOT", async () => {
    const makeSparse = () => {
      const a = new Array<unknown>(3);
      a[0] = 1;
      a[2] = 3;
      return a;
    };
    const SparseLeft = s.intersection(
      s.array(s.unknown()).transform(s.array(s.unknown()), makeSparse),
      s.array(s.unknown()).transform(s.array(s.unknown()), () => [1, 2, 3]),
    );
    const SparseRight = s.intersection(
      s.array(s.unknown()).transform(s.array(s.unknown()), () => [1, 2, 3]),
      s.array(s.unknown()).transform(s.array(s.unknown()), makeSparse),
    );
    const SparseUndef = s.intersection(
      s.array(s.unknown()).transform(s.array(s.unknown()), makeSparse),
      s.array(s.unknown()).transform(s.array(s.unknown()), () => [1, undefined, 3]),
    );

    const { mod, cleanup } = await compileAndLoadAot({ SparseLeft, SparseRight, SparseUndef });
    try {
      for (const name of ["SparseLeft", "SparseRight"] as const) {
        const schema = name === "SparseLeft" ? SparseLeft : SparseRight;
        const rRef = refDecode(schema, []);
        const rFast = schema.decode([]);
        const rAot = (mod[`decode${name}`] as (v: unknown) => Result<unknown>)([]);
        expect(rRef.ok).toBe(false);
        expect(rFast.ok).toBe(false);
        expect(rAot.ok).toBe(false);
      }
      const uRef = refDecode(SparseUndef, []);
      const uFast = SparseUndef.decode([]);
      const uAot = (mod.decodeSparseUndef as (v: unknown) => Result<unknown>)([]);
      expect(uRef).toEqual({ ok: true, value: [1, undefined, 3] });
      expect(uFast).toEqual(uRef);
      expect(uAot).toEqual(uRef);
    } finally {
      await cleanup();
    }
  });

  test("Boundary #22: toJsonSchema hoists shared DAGs in linear time, sanitizes cyclic/class/BigInt defaults, and emits { not: {} } for unsatisfiable safeInt/Infinity", () => {
    // 1. Depth-27 shared binary DAG (2^27 leaves if expanded) must export fast & compactly via $defs (I40)
    let dag: AnySchema = s.object({ v: s.int() });
    for (let i = 0; i < 27; i++) {
      dag = s.object({ l: dag, r: dag });
    }
    const t0 = performance.now();
    const dagJs = toJsonSchema(dag);
    const elapsed = performance.now() - t0;
    const serialized = JSON.stringify(dagJs);
    expect(elapsed).toBeLessThan(500);
    expect(serialized.length).toBeLessThan(100_000);
    expect(dagJs.$defs).toBeDefined();
    expect(Object.keys(dagJs.$defs ?? {}).length).toBeGreaterThan(0);

    // 1b. Shared hoisted node referenced by `s.recursive` must NOT emit self-referencing `{ $ref: "#/$defs/MyLazy" }`
    let subDag: AnySchema = s.object({ v: s.string() });
    for (let i = 0; i < 12; i++) subDag = s.object({ a: subDag, b: subDag });
    const Shared = s.object({ x: s.int(), dag: subDag });
    const LazyRef = s.recursive(() => Shared, "MyLazy");
    const LazyHoistRoot = s.object({ r1: LazyRef, r2: Shared, r3: Shared });
    const lazyHoistJs = toJsonSchema(LazyHoistRoot);
    const myLazyDef = (lazyHoistJs.$defs as Record<string, Record<string, unknown>> | undefined)
      ?.MyLazy;
    expect(myLazyDef?.type).toBe("object");
    expect(myLazyDef?.$ref).toBeUndefined();

    // 2. Cyclic default/examples must never crash JSON.stringify
    const cycObj: Record<string, unknown> = { a: 1 };
    cycObj.self = cycObj;
    const cycArr: unknown[] = [1];
    cycArr.push(cycArr);
    const cycJs = toJsonSchema(
      s
        .unknown()
        .default(cycObj)
        .meta({ examples: [cycObj, cycArr, { ok: 1 }] }),
    );
    expect(() => JSON.stringify(cycJs)).not.toThrow();
    expect(cycJs.default).toBeUndefined();
    expect(cycJs.examples).toEqual([{ ok: 1 }]);

    // 3. Non-plain class instance containing BigInt and Date with toJSON()
    class Box {
      n = 9007199254740993n;
      tag = "ok";
    }
    const boxJs = toJsonSchema(s.unknown().default(new Box()));
    expect(() => JSON.stringify(boxJs)).not.toThrow();
    expect(boxJs.default).toEqual({ n: "9007199254740993", tag: "ok" });

    const dateJs = toJsonSchema(s.unknown().default(new Date("2025-01-01T00:00:00.000Z")));
    expect(dateJs.default).toBe("2025-01-01T00:00:00.000Z");

    // 4. Unsafe BigInt precision (> MAX_SAFE_INTEGER) must not silently round
    const unsafeBig = 9007199254740993n;
    expect(toJsonSchema(s.literal(unsafeBig)).const).toBe("9007199254740993");
    expect(toJsonSchema(s.union([s.literal(1n), s.literal(unsafeBig)])).anyOf).toEqual([
      { const: 1 },
      { const: "9007199254740993" },
    ]);
    expect(toJsonSchema(s.bigint({ min: unsafeBig })).minimum).toBeUndefined();
    expect(toJsonSchema(s.bigint({ max: -unsafeBig })).maximum).toBeUndefined();
    expect(toJsonSchema(s.bigint().default(unsafeBig)).default).toBe("9007199254740993");

    // 5. Unsatisfiable infinite / out-of-safeInt number bounds export as { not: {} }
    for (const bad of [
      s.safeInt({ min: Infinity }),
      s.safeInt({ max: -Infinity }),
      s.safeInt({ min: 1e20 }),
      s.safeInt({ exclusiveMin: Number.MAX_SAFE_INTEGER }),
      s.safeInt({ exclusiveMax: Number.MIN_SAFE_INTEGER }),
      s.number({ min: Infinity }),
      s.number({ max: -Infinity }),
      s.number({ finite: false, min: Infinity }),
      s.number({ finite: false, max: -Infinity }),
      s.number({ finite: false, exclusiveMin: Infinity }),
      s.number({ finite: false, exclusiveMax: -Infinity }),
    ]) {
      expect(toJsonSchema(bad).not).toEqual({});
    }
  });

  test("Boundary #23: fromJsonSchema rejects invalid $id/$schema, non-positive multipleOf, invalid count/length bounds, and malformed regex patterns with UnsupportedJsonSchemaError", () => {
    const invalidSchemas: Record<string, unknown>[] = [
      { $id: 123, type: "string" },
      { $id: "", type: "string" },
      { $id: "   ", type: "string" },
      { $schema: 123, type: "string" },
      { type: "number", multipleOf: 0 },
      { type: "number", multipleOf: -2 },
      { type: "number", multipleOf: Infinity },
      { type: "number", minimum: Infinity },
      { type: "number", maximum: -Infinity },
      { type: "string", minLength: -1 },
      { type: "string", maxLength: 1.5 },
      { type: "string", minLength: Infinity },
      { type: "array", minItems: -1 },
      { type: "array", maxItems: 2.5 },
      { type: "array", minItems: Infinity },
      { type: "object", minProperties: -1 },
      { type: "object", maxProperties: 0.5 },
      { type: "object", maxProperties: Infinity },
      { type: "array", contains: { type: "number" }, minContains: -1 },
      { type: "array", contains: { type: "number" }, maxContains: 1.2 },
      { type: "string", pattern: "[" },
      { type: "object", patternProperties: { "[": { type: "number" } } },
    ];
    for (const invalid of invalidSchemas) {
      expect(() => fromJsonSchema(invalid), JSON.stringify(invalid)).toThrow(
        UnsupportedJsonSchemaError,
      );
    }
  });

  test("Boundary #24: transform output try/catch scoping, diffSchemas NaN reflexivity, null package.json guard, and templateLiteral duplicate named capture groups", async () => {
    // 1. Transform output validation errors (throwing getter on output) are NOT swallowed into fn's catch block (Ref === AOT)
    const ThrowingFn = s.string().transform(s.string(), () => {
      throw new Error("fn failed");
    });
    const ThrowingOutGetter = s.string().transform(s.object({ a: s.int() }), () => ({
      get a(): number {
        throw new Error("getter boom");
      },
    }));
    const { mod, cleanup } = await compileAndLoadAot({ ThrowingFn, ThrowingOutGetter });
    try {
      const fnRef = refDecode(ThrowingFn, "x");
      const fnAot = (mod.decodeThrowingFn as (v: unknown) => Result<unknown>)("x");
      expect(fnRef).toEqual({
        ok: false,
        issues: [{ path: [], code: "custom", message: "fn failed" }],
      });
      expect(fnAot).toEqual(fnRef);

      expect(() => refDecode(ThrowingOutGetter, "x")).toThrow("getter boom");
      expect(() => (mod.decodeThrowingOutGetter as (v: unknown) => Result<unknown>)("x")).toThrow(
        "getter boom",
      );
    } finally {
      await cleanup();
    }

    // 2. diffSchemas(s.literal(NaN), s.literal(NaN)) is reflexive
    const nanDiff = diffSchemas(s.literal(Number.NaN), s.literal(Number.NaN));
    expect(nanDiff.changes).toEqual([]);
    expect(nanDiff.breaking).toEqual([]);

    // 3. resolveEsmPackageFallbackSync handles package.json containing `null` or `[]` without throwing
    const tmpPkg = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-b24-"));
    try {
      const nmPkg = path.join(tmpPkg, "node_modules", "null-pkg");
      await fsp.mkdir(nmPkg, { recursive: true });
      await fsp.writeFile(path.join(nmPkg, "package.json"), "null", "utf8");
      expect(resolveEsmPackageFallbackSync("null-pkg", tmpPkg)).toBeNull();

      await fsp.writeFile(path.join(nmPkg, "package.json"), "[]", "utf8");
      expect(resolveEsmPackageFallbackSync("null-pkg", tmpPkg)).toBeNull();
    } finally {
      await fsp.rm(tmpPkg, { recursive: true, force: true });
    }

    // 4. templateLiteral with duplicate named capture groups & backreferences projects valid JSON Schema regex
    const dupTpl = s.templateLiteral([
      s.string({ pattern: /(?<x>[a-z]+)-\k<x>/ }),
      ":",
      s.string({ pattern: /(?<x>[0-9]+)-\k<x>/ }),
      ":",
      s.string({ pattern: /(?<x>[A-Z])(?<x_1>[A-Z])-\k<x>\k<x_1>/ }),
    ]);
    const tplJs = toJsonSchema(dupTpl);
    expect(typeof tplJs.pattern).toBe("string");
    expect(() => new RegExp(tplJs.pattern as string, "u")).not.toThrow();
    const roundTripped = fromJsonSchema(tplJs);
    for (const [sample, ok] of [
      ["ab-ab:12-12:XY-XY", true],
      ["ab-cd:12-12:XY-XY", false],
      ["ab-ab:12-34:XY-XY", false],
      ["ab-ab:12-12:XY-YX", false],
    ] as const) {
      expect(dupTpl.is(sample)).toBe(ok);
      expect(roundTripped.is(sample)).toBe(ok);
    }

    // Lookbehind & character class with `(?<x>...)` must not corrupt projection
    const lbTpl = s.templateLiteral([
      s.string({ pattern: /(?<x>a)[(?<x>)]/ }),
      "-",
      s.string({ pattern: /(?<=(?<x>b))c/ }),
    ]);
    const lbJs = toJsonSchema(lbTpl);
    expect(() => new RegExp(lbJs.pattern as string, "u")).not.toThrow();
  });
});
