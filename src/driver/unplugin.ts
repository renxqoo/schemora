import fs from "node:fs/promises";
import path from "node:path";
import { runBuild } from "./job.ts";
import { loaderForPath, type BundlerAotPluginOptions } from "./shared.ts";
import type { SourceMapV3 } from "./sourcemap.ts";
import { mayContainCompileCall } from "./transform-source.ts";

export type { BundlerAotPluginOptions, SourceMapV3 };

const VIRTUAL_PREFIX = "\0schemora-aot:";

async function compileLoadedModule(
  schemaPath: string,
  opts: BundlerAotPluginOptions,
): Promise<{ code: string; watchFiles: string[] }> {
  return runBuild({
    kind: "module",
    file: schemaPath,
    options: { ...opts, schemaModuleImport: schemaPath, ts: false },
  });
}

export interface RollupPluginContext {
  addWatchFile?(id: string): void;
}

export interface ViteModuleNodeLike {
  readonly id?: string | null;
}

export interface ViteHotUpdateContextLike {
  readonly file: string;
  readonly server: {
    readonly moduleGraph: {
      getModuleById(id: string): ViteModuleNodeLike | undefined;
      invalidateModule?(mod: ViteModuleNodeLike): void;
    };
  };
  readonly modules: ViteModuleNodeLike[];
}

export interface RollupAotPlugin {
  readonly name: string;
  readonly enforce?: "pre" | "post";
  resolveId(source: string, importer?: string): string | null;
  load(this: RollupPluginContext | void, id: string): Promise<string | null>;
  transform?(
    this: RollupPluginContext | void,
    code: string,
    id: string,
  ): Promise<{ readonly code: string; readonly map: SourceMapV3 } | null>;
  handleHotUpdate?(ctx: ViteHotUpdateContextLike): ViteModuleNodeLike[] | undefined;
}

/**
 * Zero-dependency universal Rollup / Rolldown / Vite AOT plugin.
 * Supports BOTH `?aot` virtual modules (with transitive watch & Vite HMR) AND in-file
 * `s.compile(...)` / granular compile rewriting with accurate SourceMap v3 generation.
 */
export function schemoraRollupPlugin(opts: BundlerAotPluginOptions = {}): RollupAotPlugin {
  const depToImporters = new Map<string, Set<string>>();
  const filesByImporter = new Map<string, readonly string[]>();
  function track(context: RollupPluginContext | void, id: string, files: readonly string[]): void {
    for (const file of filesByImporter.get(id) ?? []) {
      const ids = depToImporters.get(file);
      if (!ids) continue;
      ids.delete(id);
      if (ids.size === 0) depToImporters.delete(file);
    }
    if (files.length === 0) filesByImporter.delete(id);
    else filesByImporter.set(id, files);
    for (const file of files) {
      context?.addWatchFile?.(file);
      const ids = depToImporters.get(file) ?? new Set<string>();
      ids.add(id);
      depToImporters.set(file, ids);
    }
  }

  return {
    name: "schemora-aot",
    enforce: "pre",
    resolveId(source: string, importer?: string): string | null {
      if (!source.endsWith("?aot")) return null;
      const cleanSpecifier = source.slice(0, -4);
      const baseDir = importer !== undefined ? path.dirname(importer) : process.cwd();
      const resolved = path.resolve(baseDir, cleanSpecifier);
      return `${VIRTUAL_PREFIX}${resolved}`;
    },
    async load(this: RollupPluginContext | void, id: string): Promise<string | null> {
      if (!id.startsWith(VIRTUAL_PREFIX)) return null;
      const schemaPath = id.slice(VIRTUAL_PREFIX.length);
      const { code, watchFiles } = await compileLoadedModule(schemaPath, opts);
      track(this, id, watchFiles);
      return code;
    },
    async transform(
      this: RollupPluginContext | void,
      code: string,
      id: string,
    ): Promise<{ readonly code: string; readonly map: SourceMapV3 } | null> {
      if (opts.transformInFile === false) return null;
      if (id.startsWith("\0") || id.includes("node_modules")) return null;
      if (!mayContainCompileCall(code)) {
        if (filesByImporter.has(id)) track(this, id, []);
        return null;
      }
      const cleanId = id.split("?")[0] ?? id;
      const res = await runBuild({ kind: "transform", source: code, file: cleanId, options: opts });
      track(this, id, res?.watchedFiles ?? []);
      if (res === null) return null;
      return { code: res.code, map: res.map };
    },
    handleHotUpdate(ctx: ViteHotUpdateContextLike): ViteModuleNodeLike[] | undefined {
      const normalized = path.resolve(ctx.file);
      const affected: ViteModuleNodeLike[] = [];
      const importers = depToImporters.get(normalized);
      if (importers !== undefined) {
        for (const imp of importers) {
          const impMod = ctx.server.moduleGraph.getModuleById(imp);
          if (impMod !== undefined) {
            ctx.server.moduleGraph.invalidateModule?.(impMod);
            affected.push(impMod);
          }
        }
      }
      return affected.length > 0 ? [...ctx.modules, ...affected] : undefined;
    },
  };
}

export const schemoraVitePlugin = schemoraRollupPlugin;

export interface EsbuildOnResolveArgs {
  readonly path: string;
  readonly resolveDir: string;
}

export interface EsbuildOnLoadArgs {
  readonly path: string;
}

export interface EsbuildBuildLike {
  onResolve(
    options: { readonly filter: RegExp },
    callback: (args: EsbuildOnResolveArgs) => { readonly path: string; readonly namespace: string },
  ): void;
  onLoad(
    options: { readonly filter: RegExp; readonly namespace?: string },
    callback: (args: EsbuildOnLoadArgs) => Promise<
      | {
          readonly contents: string;
          readonly loader: "js" | "ts" | "tsx" | "jsx";
          readonly resolveDir: string;
          readonly watchFiles: string[];
        }
      | null
      | undefined
    >,
  ): void;
}

export interface EsbuildAotPlugin {
  readonly name: string;
  setup(build: EsbuildBuildLike): void;
}

/**
 * Zero-dependency esbuild AOT plugin with native watch-mode transitive file tracking (`watchFiles`).
 */
export function schemoraEsbuildPlugin(opts: BundlerAotPluginOptions = {}): EsbuildAotPlugin {
  return {
    name: "schemora-aot",
    setup(build) {
      build.onResolve({ filter: /\?aot$/ }, (args) => {
        const cleanSpecifier = args.path.slice(0, -4);
        const resolved = path.resolve(args.resolveDir, cleanSpecifier);
        return {
          path: resolved,
          namespace: "schemora-aot",
        };
      });

      build.onLoad({ filter: /.*/, namespace: "schemora-aot" }, async (args) => {
        const { code, watchFiles } = await compileLoadedModule(args.path, {
          targetEngine: "v8",
          ...opts,
        });
        return {
          contents: code,
          loader: "js",
          resolveDir: path.dirname(args.path),
          watchFiles,
        };
      });

      if (opts.transformInFile !== false) {
        build.onLoad({ filter: /\.(?:[cm]?[jt]sx?)$/ }, async (args) => {
          if (args.path.includes("node_modules")) return null;
          const source = await fs.readFile(args.path, "utf8");
          if (!mayContainCompileCall(source)) return null;
          const res = await runBuild({
            kind: "transform",
            source,
            file: args.path,
            options: { targetEngine: "v8", ...opts },
          });
          if (res === null) return null;
          return {
            contents: res.code,
            loader: loaderForPath(args.path),
            resolveDir: path.dirname(args.path),
            watchFiles: [args.path, ...res.watchedFiles],
          };
        });
      }
    },
  };
}
