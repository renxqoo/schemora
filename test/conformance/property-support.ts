import { expect } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { emitSchemasModule } from "../../src/compiler/codegen/emit-module.ts";
import { refDecode, refEncode, refIs, refValidateStringify } from "../../src/ref/index.ts";
import { type AnySchema, type EncodableSchema, type Result } from "../../src/index.ts";

// Deterministic Mulberry32 PRNG for reproducible property testing across JSC, Bun AOT & Node.
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

// Helper to compile a map of dynamic schemas into a real zero-eval AOT module and bind deps.
export async function compileAndLoadAot(
  schemas: Record<string, AnySchema>,
  opts?: {
    readonly maxDepth?: number;
    readonly targetEngine?: "auto" | "bun" | "v8";
  },
): Promise<{
  readonly mod: Record<string, unknown>;
  readonly code: string;
  readonly cleanup: () => Promise<void>;
}> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-prop-"));

  const cleanup = () => fsp.rm(tmpDir, { recursive: true, force: true });
  try {
    const code = emitSchemasModule(schemas, {
      schemaModuleImport: "./schemas.mjs",
      runtimeImport: path.resolve("src/runtime/index.ts"),
      coreImport: path.resolve("src/index.ts"),
      ts: false,
      ...opts,
    });
    // Exercise the generated import and binding code unchanged, including aliased names.
    const names = Object.keys(schemas);
    const source = path.join(tmpDir, "schemas.mjs");
    const output = path.join(tmpDir, "aot.mjs");
    await fsp.writeFile(
      source,
      `export let ${names.join(",")};
      export default function bind(values) { ({${names.join(",")}} = values); }`,
    );
    const module = (await import(source)) as { default: (values: typeof schemas) => void };
    module.default(schemas);
    await fsp.writeFile(output, code);
    return { mod: (await import(output)) as Record<string, unknown>, code, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export type IdentityCase = readonly [unknown, boolean, string?];
export type IdentityMatrix = Record<
  string,
  { schema: EncodableSchema; cases: readonly IdentityCase[] }
>;

// Every expectation comes from the generated input, independently of the IR.
export async function verifyIdentity(matrix: IdentityMatrix, opts: { maxDepth?: number } = {}) {
  const schemas = Object.fromEntries(
    Object.entries(matrix).map(([name, entry]) => [name, entry.schema]),
  );
  const { mod, code, cleanup } = await compileAndLoadAot(schemas, opts);
  try {
    expect(code).not.toContain("new Function");
    expect(code).not.toMatch(/\beval\s*\(/);
    for (const [name, { schema, cases }] of Object.entries(matrix)) {
      const guard = mod["is" + name] as (v: unknown) => boolean;
      const decode = mod["decode" + name] as (v: unknown) => Result<unknown>;
      const encode = mod["encode" + name] as (v: unknown) => Result<unknown>;
      const checked = mod["validateStringify" + name] as (v: unknown) => Result<string>;
      for (const [value, ok, description] of cases) {
        const label = `${description ?? name} ${JSON.stringify(value)}`;
        expect(refIs(schema, value, opts), label).toBe(ok);
        expect(guard(value), label).toBe(ok);
        const result = refDecode(schema, value, opts);
        expect(result.ok, label).toBe(ok);
        expect(decode(value), label).toEqual(result);
        if (result.ok) expect(result.value, label).toEqual(value);
        else expect(result.issues.length, label).toBeGreaterThan(0);
        const encoded = refEncode(schema, value, opts);
        expect(encoded.ok, label).toBe(ok);
        expect(encode(value), label).toEqual(encoded);
        if (encoded.ok) expect(encoded.value, label).toEqual(value);
        const json = refValidateStringify(schema, value, opts);
        expect(json.ok, label).toBe(ok);
        expect(checked(value), label).toEqual(json);
        // Compare JSON values after the same wire projection, including -0 → 0.
        if (json.ok)
          expect(JSON.parse(json.value), label).toEqual(JSON.parse(JSON.stringify(value)));
      }
    }
  } finally {
    await cleanup();
  }
}
