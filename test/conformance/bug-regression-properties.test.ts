import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { auditSchema } from "../../src/audit/index.ts";
import {
  analyzeSchema,
  emitSchemaModule,
  emitSchemasModule,
  SchemaCompileError,
} from "../../src/compiler/index.ts";
import { extractPatternBindingNames, extractTopLevelDecls } from "../../src/driver/decl-scan.ts";
import { sanitizeExecArgv } from "../../src/driver/job.ts";
import { generateSourceMap } from "../../src/driver/sourcemap.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import {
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
  type AnySchema,
  type Issue,
  type IssueTree,
  type Result,
  type Schema,
} from "../../src/index.ts";
import type { TemplatePattern } from "../../src/ir/ast.ts";
import { matchTemplate } from "../../src/ir/template-match.ts";
import { refDecode, refIs, refStringify, refValidateStringify } from "../../src/ref/index.ts";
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
