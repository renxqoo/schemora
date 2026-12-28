import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { emitSchemaModule } from "../../src/compiler/index.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import { analyzeSchema, SchemaCompileError } from "../../src/compiler/mid/analyze.ts";
import { isRegexEscapeFree } from "../../src/compiler/mid/escape-free.ts";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import { s } from "../../src/ir/builders.ts";
import { toJsonSchema } from "../../src/json-schema/index.ts";
import { toStandardSchema } from "../../src/standard/index.ts";
import * as AOT from "../fixtures/conformance.gen.ts";
import * as Schemas from "../fixtures/conformance.schema.ts";

describe("Compiler Diagnostics, Escape-Free Proof, JSON Schema, Standard Schema & Bun AOT Plugin", () => {
  test("detects unsatisfiable schemas at compile time", () => {
    expect(() => analyzeSchema(s.string({ min: 10, max: 5 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.string({ min: -1 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.number({ min: 5, max: 2 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.number({ exclusiveMin: 5, max: 5 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.number({ int: true, min: 0.2, max: 0.8 }))).toThrow(
      SchemaCompileError,
    );
    expect(() => analyzeSchema(s.number({ multipleOf: 0 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.number({ multipleOf: -2 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.array(s.string(), { min: 5, max: 2 }))).toThrow(
      SchemaCompileError,
    );
    expect(() => analyzeSchema(s.bigint({ min: 10n, max: 2n }))).toThrow(SchemaCompileError);
  });

  test("static escape-free regex proof is sound (never misclassifies unsafe regexes)", () => {
    // Proven safe
    expect(isRegexEscapeFree(/^[a-z0-9-]+$/)).toBe(true);
    expect(isRegexEscapeFree(/^\d{4}-\d{2}-\d{2}$/)).toBe(true);
    expect(isRegexEscapeFree(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}$/)).toBe(true);
    expect(isRegexEscapeFree(/^(?:pending|paid|shipped)$/)).toBe(true);

    // Must NOT be marked escape-free!
    expect(isRegexEscapeFree(/[a-z]+/)).toBe(false); // Unanchored!
    expect(isRegexEscapeFree(/^.+$/)).toBe(false); // Dot matches " and \
    expect(isRegexEscapeFree(/^[^a]+$/)).toBe(false); // Negated class matches " and \
    expect(isRegexEscapeFree(/^[a-z\s]+$/)).toBe(false); // \s matches \n, \r, \t
    expect(isRegexEscapeFree(/^[!-~]+$/)).toBe(false); // Range !-~ includes " (0x22) and \ (0x5c)!
    expect(isRegexEscapeFree(/^a"b$/)).toBe(false); // Literal quote
    expect(isRegexEscapeFree(/^a\\b$/)).toBe(false); // Literal backslash
  });

  test("emits JSON Schema 2020-12 (wire & domain), LLM strict subset, and recursive $defs", () => {
    const wireJs = toJsonSchema(Schemas.BidirectionalOrderSchema, { side: "wire" });
    expect(wireJs.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(wireJs.type).toBe("object");
    const props = wireJs.properties as Record<string, Record<string, unknown>>;
    expect(props.createdAt?.type).toBe("string");
    expect(props.createdAt?.format).toBe("date-time");
    expect(props.total?.type).toBe("integer");

    const llmStrict = toJsonSchema(Schemas.OrderSchema, { side: "wire", target: "llm-strict" });
    expect(llmStrict.additionalProperties).toBe(false);
    expect(llmStrict.required).toEqual(["id", "status", "amount", "note"]);

    const recJs = toJsonSchema(Schemas.TypiaObjectRecursiveSchema);
    expect(recJs.$ref).toBe("#/$defs/Department");
    expect((recJs.$defs as Record<string, unknown>).Department).toBeDefined();
  });

  test("StandardSchemaV1 + StandardJSONSchemaV1 works with AOT compiled decode", () => {
    const std = toStandardSchema(Schemas.OrderSchema, AOT.decodeOrder);
    expect(std["~standard"].version).toBe(1);
    expect(std["~standard"].vendor).toBe("schemora");

    const ok = std["~standard"].validate({ id: "ord-1", status: "paid", amount: 50 });
    expect(ok.issues).toBeUndefined();
    expect("value" in ok && ok.value).toEqual({ id: "ord-1", status: "paid", amount: 50 });

    const bad = std["~standard"].validate({ id: "BAD!", status: "nope", amount: -1 });
    expect(bad.issues?.length).toBeGreaterThanOrEqual(3);

    const inputJsonSchema = std["~standard"].jsonSchema?.input({ target: "draft-2020-12" });
    expect(inputJsonSchema?.type).toBe("object");
  });

  test("object shape combinators (pick, omit, partial, merge) preserve pure IR semantics", () => {
    const Base = s.object({ a: s.string(), b: s.number({ int: true }), c: s.boolean() });
    const Picked = Base.pick(["a", "c"]);
    const Omitted = Base.omit(["b"]);
    const Partialed = Picked.partial();
    const Merged = Omitted.merge(s.object({ d: s.string() }));

    expect(analyzeSchema(Picked).root.kind).toBe("object");
    expect(analyzeSchema(Omitted).root.kind).toBe("object");
    expect(analyzeSchema(Partialed).root.kind).toBe("object");
    expect(analyzeSchema(Merged).root.kind).toBe("object");

    const jsMerged = toJsonSchema(Merged);
    expect(Object.keys(jsMerged.properties as Record<string, unknown>).sort()).toEqual([
      "a",
      "c",
      "d",
    ]);
  });

  test("Bun.build + schemoraBunPlugin compiles ?aot import to zero-eval standalone bundle", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-bun-aot-"));
    try {
      const schemaFile = path.join(tmpDir, "widget.schema.ts");
      const entryFile = path.join(tmpDir, "entry.ts");
      const irImport = path.resolve("src/index.ts");
      const runtimeImport = path.resolve("src/runtime/index.ts");

      await fs.writeFile(
        schemaFile,
        `import { s } from ${JSON.stringify(irImport)};
export const WidgetSchema = s.object({
  id: s.string({ min: 1, max: 16, pattern: /^[a-z0-9-]+$/ }),
  count: s.number({ int: true, min: 0 }),
});
`,
      );
      await fs.writeFile(
        entryFile,
        `export { isWidget, decodeWidget, stringifyWidget } from "./widget.schema.ts?aot";\n`,
      );

      const built = await Bun.build({
        entrypoints: [entryFile],
        outdir: path.join(tmpDir, "dist"),
        target: "bun",
        plugins: [
          schemoraBunPlugin({
            runtimeImport,
            coreImport: irImport,
            targetEngine: "bun",
          }),
        ],
      });

      expect(built.success).toBe(true);
      const outPath = built.outputs[0]!.path;
      const bundleCode = await fs.readFile(outPath, "utf8");

      // Zero eval / zero new Function!
      expect(bundleCode).not.toContain("new Function");
      expect(bundleCode).not.toMatch(/\beval\s*\(/);
      // Schema builder IR code completely tree-shaken away!
      expect(bundleCode).not.toContain("s.object");

      const mod = (await import(outPath)) as {
        isWidget: (v: unknown) => boolean;
        decodeWidget: (v: unknown) => { ok: boolean; value?: unknown };
        stringifyWidget: (v: unknown) => string;
      };
      expect(mod.isWidget({ id: "w-1", count: 5 })).toBe(true);
      expect(mod.isWidget({ id: "BAD", count: -1 })).toBe(false);
      expect(mod.decodeWidget({ id: "w-1", count: 5, extra: 99 })).toEqual({
        ok: true,
        value: { id: "w-1", count: 5 },
      });
      expect(mod.stringifyWidget({ id: "w-1", count: 5 })).toBe('{"id":"w-1","count":5}');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("I6: recursive exits depend on feasible branches and projected object size", () => {
  for (const n of [0, 1, 2]) {
    const link = s.recursive<unknown>((self) =>
      s.when(s.never(), { then: s.array(self), else: s.literal(n) }),
    );
    expect(analyzeSchema(link).isEncodable).toBe(true);
    for (const extraKeys of ["strip", "reject", "passthrough"] as const) {
      const fields = Object.fromEntries(
        Array.from({ length: n }, (_, i) => ["x" + i, s.int().optional()]),
      );
      for (const minProps of [n, n + 1]) {
        const tree = s.recursive<unknown>((self) =>
          s.object({ ...fields, next: self.optional() }, { minProps, extraKeys }),
        );
        if (minProps > n && extraKeys !== "passthrough")
          expect(() => analyzeSchema(tree)).toThrow(SchemaCompileError);
        else expect(analyzeSchema(tree).isEncodable).toBe(true);
      }
    }
  }
});

test("shared schema subgraphs stay shared after normalization and retain per-path warnings", () => {
  for (const depth of [1, 5, 12, 27]) {
    let graph: import("../../src/ir/schema-types.ts").EncodableSchema = s.int();
    for (let i = 0; i < depth; i++) graph = s.object({ left: graph, right: graph });
    const emitted = emitSchemaModule(graph, { name: "Shared", methods: ["is"] });
    // This family has 2^depth paths and only depth+1 distinct nodes.
    expect(emitted.code.length).toBeLessThan(1024 * (depth + 1));
    expect(auditSchema(graph).findings).toEqual([]);
    const union = s.union([graph, s.string()]);
    expect(diffSchemas(union, s.union([s.string(), graph])).compatible).toBe(true);
    expect(
      analyzeSchema(s.recursive<unknown>((self) => s.object({ graph, next: self.optional() })))
        .isEncodable,
    ).toBe(true);
    let node = emitted.analyzed.root;
    for (let i = 0; i < depth; i++) {
      if (node.kind !== "object") throw Error("expected a shared object");
      const left = node.props[0]!.schema;
      expect(left === node.props[1]!.schema).toBe(true);
      node = left;
    }
  }
  const dead = s.string().or(s.literal("a"));
  expect(analyzeSchema(s.object({ left: dead, right: dead })).warnings.map((w) => w.path)).toEqual([
    "left",
    "right",
  ]);
});

test("finite numeric branches cannot shadow an infinite member", () => {
  for (const n of [1, -1, Infinity, -Infinity]) {
    const report = analyzeSchema(s.number().or(s.enum([n, 0])));
    expect(report.warnings.some((w) => w.code === "dead_union_branch")).toBe(Number.isFinite(n));
  }
});
