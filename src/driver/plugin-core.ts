import fs from "node:fs/promises";
import path from "node:path";
import { runBuild, type LoadedModule } from "./job.ts";
import { mayContainCompileCall } from "./source-scan.ts";
import {
  AOT_NAMESPACE,
  AOT_SUFFIX,
  isNodeModulesPath,
  loaderForPath,
  stripQuery,
  type BundlerAotPluginOptions,
  type InFileTransformResult,
} from "./types.ts";

export const ANY_FILTER = /.*/;

export interface AotLoadResult {
  readonly contents: string;
  readonly loader: "js" | "ts" | "tsx" | "jsx";
  readonly resolveDir: string;
  readonly watchFiles: string[];
}

export function resolveAotSpecifier(specifier: string, resolveDir?: string): string | null {
  if (!specifier.endsWith(AOT_SUFFIX)) return null;
  const cleanSpecifier = specifier.slice(0, -AOT_SUFFIX.length);
  const baseDir = resolveDir !== undefined ? resolveDir : process.cwd();
  return path.resolve(baseDir, cleanSpecifier);
}

export function resolveAotFromImporter(specifier: string, importer?: string): string | null {
  const cleanImporter = importer !== undefined ? stripQuery(importer) : undefined;
  return resolveAotSpecifier(
    specifier,
    cleanImporter !== undefined ? path.dirname(cleanImporter) : undefined,
  );
}

export async function compileAotModule(
  schemaPath: string,
  opts: BundlerAotPluginOptions,
  defaultEngine?: "bun" | "v8",
): Promise<LoadedModule> {
  return runBuild({
    kind: "module",
    file: schemaPath,
    options: {
      ...(defaultEngine !== undefined ? { targetEngine: defaultEngine } : {}),
      ...opts,
      schemaModuleImport: schemaPath,
      ts: false,
    },
  });
}

export async function transformSourceFile(
  source: string,
  filePath: string,
  opts: BundlerAotPluginOptions,
  defaultEngine?: "bun" | "v8",
): Promise<InFileTransformResult | null> {
  if (!mayContainCompileCall(source)) return null;
  return runBuild({
    kind: "transform",
    source,
    file: filePath,
    options: {
      ...(defaultEngine !== undefined ? { targetEngine: defaultEngine } : {}),
      ...opts,
    },
  });
}

export function createBundlerAotHooks(
  opts: BundlerAotPluginOptions,
  defaultEngine: "bun" | "v8",
): {
  resolveAot(args: { readonly path: string; readonly resolveDir: string }): {
    readonly path: string;
    readonly namespace: string;
  };
  loadAot(args: { readonly path: string }): Promise<AotLoadResult>;
  loadInFile(args: { readonly path: string }): Promise<AotLoadResult | null>;
} {
  return {
    resolveAot(args) {
      const resolved =
        resolveAotSpecifier(args.path, args.resolveDir) ?? path.resolve(args.resolveDir, args.path);
      return {
        path: resolved,
        namespace: AOT_NAMESPACE,
      };
    },
    async loadAot(args) {
      const { code, watchFiles } = await compileAotModule(args.path, opts, defaultEngine);
      return {
        contents: code,
        loader: "js",
        resolveDir: path.dirname(args.path),
        watchFiles,
      };
    },
    async loadInFile(args) {
      if (isNodeModulesPath(args.path)) return null;
      const source = await fs.readFile(args.path, "utf8");
      const res = await transformSourceFile(source, args.path, opts, defaultEngine);
      if (res === null) return null;
      return {
        contents: res.code,
        loader: loaderForPath(args.path),
        resolveDir: path.dirname(args.path),
        watchFiles: [args.path, ...res.watchedFiles],
      };
    },
  };
}
