import path from "node:path";
import {
  ANY_FILTER,
  compileAotModule,
  createBundlerAotHooks,
  resolveAotFromImporter,
  transformSourceFile,
} from "./plugin-core.ts";
import { mayContainCompileCall } from "./source-scan.ts";
import type { SourceMapV3 } from "./sourcemap.ts";
import {
  AOT_NAMESPACE,
  AOT_SUFFIX_FILTER,
  SOURCE_FILE_FILTER,
  SOURCE_FILE_QUERY_FILTER,
  isNodeModulesPath,
  stripQuery,
  type BundlerAotPluginOptions,
} from "./types.ts";

export type { BundlerAotPluginOptions, SourceMapV3 };

const VIRTUAL_PREFIX = `\0${AOT_NAMESPACE}:`;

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
  const generationById = new Map<string, number>();
  const inFlightById = new Map<string, number>();

  function nextGeneration(id: string): number {
    const gen = (generationById.get(id) ?? 0) + 1;
    generationById.set(id, gen);
    return gen;
  }

  function beginInFlight(id: string): number {
    inFlightById.set(id, (inFlightById.get(id) ?? 0) + 1);
    return nextGeneration(id);
  }

  function endInFlight(id: string): void {
    const remaining = (inFlightById.get(id) ?? 0) - 1;
    if (remaining <= 0) {
      inFlightById.delete(id);
      generationById.delete(id);
    } else {
      inFlightById.set(id, remaining);
    }
  }

  function track(
    context: RollupPluginContext | void,
    id: string,
    files: readonly string[],
    generation: number,
  ): void {
    if (generationById.get(id) !== generation) return;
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
    name: AOT_NAMESPACE,
    enforce: "pre",
    resolveId(source: string, importer?: string): string | null {
      const resolved = resolveAotFromImporter(source, importer);
      return resolved !== null ? `${VIRTUAL_PREFIX}${resolved}` : null;
    },
    async load(this: RollupPluginContext | void, id: string): Promise<string | null> {
      if (!id.startsWith(VIRTUAL_PREFIX)) return null;
      const schemaPath = id.slice(VIRTUAL_PREFIX.length);
      const gen = beginInFlight(id);
      try {
        const { code, watchFiles } = await compileAotModule(schemaPath, opts);
        track(this, id, watchFiles, gen);
        return code;
      } finally {
        endInFlight(id);
      }
    },
    async transform(
      this: RollupPluginContext | void,
      code: string,
      id: string,
    ): Promise<{ readonly code: string; readonly map: SourceMapV3 } | null> {
      if (opts.transformInFile === false) return null;
      if (id.startsWith("\0") || isNodeModulesPath(id)) return null;
      if (!SOURCE_FILE_QUERY_FILTER.test(id)) return null;

      if (!mayContainCompileCall(code)) {
        if (!filesByImporter.has(id) && !generationById.has(id)) return null;
        const gen = nextGeneration(id);
        track(this, id, [], gen);
        if (!inFlightById.has(id)) generationById.delete(id);
        return null;
      }

      const gen = beginInFlight(id);
      try {
        const cleanId = stripQuery(id);
        const res = await transformSourceFile(code, cleanId, opts);
        track(this, id, res?.watchedFiles ?? [], gen);
        if (res === null) return null;
        return { code: res.code, map: res.map };
      } finally {
        endInFlight(id);
      }
    },
    handleHotUpdate(ctx: ViteHotUpdateContextLike): ViteModuleNodeLike[] | undefined {
      const normalized = path.resolve(ctx.file);
      const seenNodes = new Set<ViteModuleNodeLike>();
      const seenIds = new Set<string>();
      const baseModules: ViteModuleNodeLike[] = [];
      for (const mod of ctx.modules) {
        if (seenNodes.has(mod)) continue;
        if (typeof mod.id === "string" && seenIds.has(mod.id)) continue;
        seenNodes.add(mod);
        if (typeof mod.id === "string") seenIds.add(mod.id);
        baseModules.push(mod);
      }

      const affected: ViteModuleNodeLike[] = [];
      const importers = depToImporters.get(normalized);
      if (importers !== undefined) {
        for (const imp of importers) {
          const impMod = ctx.server.moduleGraph.getModuleById(imp);
          if (impMod !== undefined) {
            ctx.server.moduleGraph.invalidateModule?.(impMod);
            if (
              !seenNodes.has(impMod) &&
              (typeof impMod.id !== "string" || !seenIds.has(impMod.id))
            ) {
              seenNodes.add(impMod);
              if (typeof impMod.id === "string") seenIds.add(impMod.id);
              affected.push(impMod);
            }
          }
        }
      }
      return affected.length > 0 ? [...baseModules, ...affected] : undefined;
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
  const hooks = createBundlerAotHooks(opts, "v8");

  return {
    name: AOT_NAMESPACE,
    setup(build) {
      build.onResolve({ filter: AOT_SUFFIX_FILTER }, (args) => hooks.resolveAot(args));

      build.onLoad({ filter: ANY_FILTER, namespace: AOT_NAMESPACE }, (args) => hooks.loadAot(args));

      if (opts.transformInFile !== false) {
        build.onLoad({ filter: SOURCE_FILE_FILTER, namespace: "file" }, (args) =>
          hooks.loadInFile(args),
        );
      }
    },
  };
}
