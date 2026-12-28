import type { CompileWarning } from "./mid/types.ts";

export interface AotDiagnostic {
  readonly level: "info" | "warn" | "error";
  readonly file: string;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Single canonical AOT compilation option interface shared across CLI, emit-module,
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
