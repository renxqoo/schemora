import fs from "node:fs/promises";
import path from "node:path";
import * as modules from "node:module";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CompileWarning } from "../compiler/mid/analyze.ts";

export interface AotDiagnostic {
  readonly level: "info" | "warn" | "error";
  readonly file: string;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Single canonical AOT compilation option interface shared across CLI, compile-module,
 * in-file transform, Bun plugin, Rollup/Vite plugin, and esbuild plugin.
 */
export interface AotCompileOptions {
  readonly runtimeImport?: string;
  readonly coreImport?: string;
  /** Pure-IR schema import specifier (`schemora/internal/schema`) used to keep `_extractDeps` free of `ref/interpreter`. */
  readonly schemaImport?: string;
  readonly targetEngine?: "auto" | "bun" | "v8";
  readonly maxDepth?: number;
  readonly rejectReDoS?: boolean;
  /** Throw a build error instead of silently falling back to interpreter if AOT evaluation fails. */
  readonly strictAot?: boolean;
  readonly onWarning?: (schemaName: string, warnings: readonly CompileWarning[]) => void;
  readonly onDiagnostic?: (diag: AotDiagnostic) => void;
}

export interface BundlerAotPluginOptions extends AotCompileOptions {
  /** Rewrite in-file `s.compile(...)` calls in-place to zero-eval AOT functions (default: true). */
  readonly transformInFile?: boolean;
}

// Watch the modules actually loaded by the compiler. Invalidating only the
// entry URL leaves every unchanged intermediate module in the ESM cache.
export async function loadFreshSchemaModule(
  schemaPath: string,
  watched = new Set<string>(),
): Promise<Record<string, unknown>> {
  const entry = path.resolve(schemaPath);
  const sourceDir = path.dirname(entry);
  const realDir = await fs.realpath(sourceDir);
  const track = (file: string) => {
    const relative = path.relative(realDir, file);
    if (!file.includes("/node_modules/")) watched.add(path.resolve(sourceDir, relative));
  };
  if (typeof Bun !== "undefined") {
    const result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      format: "esm",
      metafile: true,
    });
    if (!result.success) throw new AggregateError(result.logs, `Failed to build ${entry}`);
    for (const input of Object.keys(result.metafile!.inputs)) track(path.resolve(input));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-"));
    try {
      // The first import in a ModuleGraph owns import.meta.main. Load the
      // schema through a separate entry so even destructured metadata has
      // normal library semantics. Preserve the entire module namespace.
      const loader = path.join(dir, "load.mjs");
      await fs.writeFile(path.join(dir, "schema.mjs"), await result.outputs[0]!.text());
      await fs.writeFile(loader, 'export * as schema from "./schema.mjs";');
      using graph = new Bun.ModuleGraph();
      const { schema } = await graph.import<{ schema: Record<string, unknown> }>(loader);
      return schema;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // Queries are unnecessary in a fresh build isolate. Track actual loads,
  // including dependencies imported by re-exports.
  watched.add(entry);
  const hooks = modules.registerHooks({
    load(url, context, next) {
      if (url.startsWith("file:")) track(fileURLToPath(url));
      return next(url, context);
    },
  });
  try {
    return (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  } finally {
    hooks.deregister();
  }
}

export function loaderForPath(filePath: string): "js" | "ts" | "tsx" | "jsx" {
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (filePath.endsWith(".ts") || filePath.endsWith(".mts") || filePath.endsWith(".cts")) {
    return "ts";
  }
  return "js";
}
