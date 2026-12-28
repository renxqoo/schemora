import type { AotCompileOptions, AotDiagnostic } from "../compiler/types.ts";
import type { SourceMapV3 } from "./sourcemap.ts";

export type { AotCompileOptions, AotDiagnostic };

export const AOT_NAMESPACE = "schemora-aot";
export const AOT_SUFFIX = "?aot";
export const AOT_SUFFIX_FILTER = /\?aot$/;
export const SOURCE_FILE_FILTER = /\.(?:[cm]?[jt]sx?)$/;
export const SOURCE_FILE_QUERY_FILTER = /\.(?:[cm]?[jt]sx?)(?:\?.*)?$/;

const NODE_MODULES_RE = /(?:^|[/\\])node_modules(?:[/\\]|$)/;

export interface BundlerAotPluginOptions extends AotCompileOptions {
  /** Rewrite in-file `s.compile(...)` calls in-place to zero-eval AOT functions (default: true). */
  readonly transformInFile?: boolean;
}

export type InFileTransformOptions = AotCompileOptions;

export interface InFileTransformResult {
  readonly code: string;
  readonly map: SourceMapV3;
  readonly compiledCount: number;
  readonly watchedFiles: readonly string[];
  readonly diagnostics: readonly AotDiagnostic[];
}

export function stripQuery(id: string): string {
  const q = id.indexOf("?");
  return q === -1 ? id : id.slice(0, q);
}

export function isTsFilePath(filePath: string): boolean {
  const clean = stripQuery(filePath);
  return (
    clean.endsWith(".ts") ||
    clean.endsWith(".tsx") ||
    clean.endsWith(".mts") ||
    clean.endsWith(".cts")
  );
}

export function loaderForPath(filePath: string): "js" | "ts" | "tsx" | "jsx" {
  const clean = stripQuery(filePath);
  if (clean.endsWith(".tsx")) return "tsx";
  if (clean.endsWith(".jsx")) return "jsx";
  if (clean.endsWith(".ts") || clean.endsWith(".mts") || clean.endsWith(".cts")) {
    return "ts";
  }
  return "js";
}

export function isNodeModulesPath(filePath: string): boolean {
  return NODE_MODULES_RE.test(filePath);
}

export function formatDiagnostic(diag: AotDiagnostic): string {
  return `[schemora AOT ${diag.level}] ${diag.file}: ${diag.message}`;
}
