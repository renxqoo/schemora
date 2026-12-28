#!/usr/bin/env bun
import fs from "node:fs/promises";
import path from "node:path";
import { emitSchemasModule } from "../src/compiler/codegen/emit-module.ts";
import type { AotCompileOptions } from "../src/compiler/types.ts";
import { loadFreshSchemaModule } from "../src/driver/module-loader.ts";

interface FixtureTarget {
  readonly schemaPath: string;
  readonly outPath: string;
  readonly options?: AotCompileOptions;
}

const TARGETS: readonly FixtureTarget[] = [
  {
    schemaPath: "test/fixtures/conformance.schema.ts",
    outPath: "test/fixtures/conformance.gen.ts",
  },
  {
    schemaPath: "test/fixtures/exhaustive.schema.ts",
    outPath: "test/fixtures/exhaustive.gen.ts",
  },
  {
    schemaPath: "test/fixtures/production.schema.ts",
    outPath: "test/fixtures/production.gen.ts",
  },
  {
    schemaPath: "test/fixtures/p0-p1.schema.ts",
    outPath: "test/fixtures/p0-p1.gen.ts",
  },
  {
    schemaPath: "test/fixtures/ai-first.schema.ts",
    outPath: "test/fixtures/ai-first.gen.ts",
  },
  {
    schemaPath: "bench/workloads.schema.ts",
    outPath: "bench/workloads.gen.ts",
    options: { targetEngine: "bun" },
  },
  {
    schemaPath: "bench/workloads.schema.ts",
    outPath: "bench/workloads.v8.gen.ts",
    options: { targetEngine: "v8" },
  },
];

async function main(): Promise<void> {
  for (const target of TARGETS) {
    const absSchema = path.resolve(target.schemaPath);
    const absOut = path.resolve(target.outPath);
    const relImport = `./${path.basename(absSchema)}`;
    const exportsMap = await loadFreshSchemaModule(absSchema);
    const code = emitSchemasModule(exportsMap, {
      schemaModuleImport: relImport,
      runtimeImport: "schemora/runtime",
      coreImport: "schemora",
      ts: true,
      ...target.options,
    });
    await fs.writeFile(absOut, code, "utf8");
    console.log(`Generated ${target.outPath} (${code.length} bytes)`);
  }
  const format = Bun.spawnSync(
    [process.execPath, "fmt", "--no-script", ...TARGETS.map((t) => t.outPath)],
    {
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (format.exitCode !== 0) throw new Error("Failed to format generated fixtures");
}

await main();
