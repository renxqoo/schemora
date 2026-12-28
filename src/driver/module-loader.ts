import fs from "node:fs/promises";
import * as modules from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadTsConfigPathsSync,
  resolveExistingFileSync,
  resolveTsPathRuleSync,
  type TsConfigPaths,
} from "./tsconfig-paths.ts";
import { isNodeModulesPath, stripQuery } from "./types.ts";

export interface LoadFreshSchemaOptions {
  /** Directory used to normalize watched symlink paths and anchor bare/tsconfig resolution. */
  readonly anchorDir?: string;
  /** Temporary directory whose files should not be added to `watched`. */
  readonly excludeDir?: string;
}

function isWithinDir(filePath: string, dirPath: string): boolean {
  return filePath === dirPath || filePath.startsWith(`${dirPath}${path.sep}`);
}

function stripUrlQueryAndHash(url: string): string {
  const hash = url.indexOf("#");
  const withoutHash = hash === -1 ? url : url.slice(0, hash);
  return stripQuery(withoutHash);
}

/**
 * Loads a schema module in a fresh graph/isolate and tracks every non-`node_modules`
 * transitive file actually loaded by the compiler.
 */
export async function loadFreshSchemaModule(
  schemaPath: string,
  watched = new Set<string>(),
  options?: LoadFreshSchemaOptions,
): Promise<Record<string, unknown>> {
  const entry = path.resolve(schemaPath);
  const anchorDir = path.resolve(options?.anchorDir ?? path.dirname(entry));
  const realAnchorDir = await fs.realpath(anchorDir).catch(() => anchorDir);
  const excludeDir =
    options?.excludeDir !== undefined ? path.resolve(options.excludeDir) : undefined;
  const realExcludeDir =
    excludeDir !== undefined ? await fs.realpath(excludeDir).catch(() => excludeDir) : undefined;

  const track = (file: string): void => {
    const abs = path.resolve(file);
    if (isNodeModulesPath(abs)) return;
    if (excludeDir !== undefined && isWithinDir(abs, excludeDir)) return;
    if (realExcludeDir !== undefined && isWithinDir(abs, realExcludeDir)) return;

    const relative = path.relative(realAnchorDir, abs);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      watched.add(path.resolve(anchorDir, relative));
    } else {
      watched.add(abs);
    }
  };

  if (typeof Bun !== "undefined") {
    const result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      format: "esm",
      metafile: true,
    });
    if (!result.success) throw new AggregateError(result.logs, `Failed to build ${entry}`);
    for (const input of Object.keys(result.metafile!.inputs)) {
      track(path.resolve(input));
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-"));
    try {
      // The first import in a ModuleGraph owns import.meta.main. Load the
      // schema through a separate entry so even destructured metadata has
      // normal library semantics. Preserve the entire module namespace.
      const loader = path.join(dir, "load.mjs");
      await fs.writeFile(path.join(dir, "schema.mjs"), await result.outputs[0]!.text());
      await fs.writeFile(loader, 'export * as schema from "./schema.mjs";');
      const graph = new Bun.ModuleGraph();
      try {
        const { schema } = await graph.import<{ schema: Record<string, unknown> }>(loader);
        return schema;
      } finally {
        graph[Symbol.dispose]();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // Node (>= 22.18.0): queries are unnecessary in a fresh build isolate.
  // Register synchronous resolve + load hooks so tsconfig paths, baseUrl,
  // extensionless `.ts`/`.tsx`/`.mts`, and NodeNext `.js -> .ts` match Bun.
  track(entry);
  const entryUrls = new Set<string>([pathToFileURL(entry).href]);
  try {
    entryUrls.add(pathToFileURL(await fs.realpath(entry)).href);
  } catch {
    // ignore realpath failures
  }
  const anchorUrl = pathToFileURL(path.join(anchorDir, "__schemora__.mjs")).href;
  const tsConfigCache = new Map<string, TsConfigPaths | null>();
  const getTsConfig = (dir: string): TsConfigPaths | null => {
    if (tsConfigCache.has(dir)) return tsConfigCache.get(dir) ?? null;
    const loaded = loadTsConfigPathsSync(dir, watched);
    tsConfigCache.set(dir, loaded);
    return loaded;
  };

  const hooks = modules.registerHooks({
    resolve(specifier, context, next) {
      if (modules.isBuiltin(specifier) || specifier.startsWith("node:")) {
        return next(specifier, context);
      }

      const parentURL = context.parentURL;
      if (parentURL === undefined || !parentURL.startsWith("file:")) {
        return next(specifier, context);
      }

      const cleanParentUrl = stripUrlQueryAndHash(parentURL);
      const isFromEvalEntry = entryUrls.has(cleanParentUrl);
      const parentFile = fileURLToPath(cleanParentUrl);
      const parentDir = isFromEvalEntry ? anchorDir : path.dirname(parentFile);

      if (
        specifier === "." ||
        specifier === ".." ||
        specifier.startsWith("./") ||
        specifier.startsWith("../") ||
        specifier.startsWith("/")
      ) {
        if (!specifier.includes("?") && !specifier.includes("#")) {
          const dirOnly = specifier === "." || specifier === ".." || specifier.endsWith("/");
          const existing = resolveExistingFileSync(path.resolve(parentDir, specifier), dirOnly);
          if (existing !== null) {
            return next(pathToFileURL(existing).href, context);
          }
        }
        return next(specifier, context);
      }

      if (
        !specifier.startsWith("file:") &&
        !specifier.startsWith("data:") &&
        !specifier.startsWith("http:") &&
        !specifier.startsWith("https:")
      ) {
        if (isFromEvalEntry || !isNodeModulesPath(parentFile)) {
          const tsPaths = getTsConfig(parentDir);
          if (tsPaths !== null) {
            const matched = resolveTsPathRuleSync(specifier, tsPaths);
            if (matched !== null) {
              return next(pathToFileURL(matched).href, context);
            }
          }
        }

        if (isFromEvalEntry) {
          try {
            return next(specifier, { ...context, parentURL: anchorUrl });
          } catch {
            // Fall through to default resolution if re-anchored lookup fails
          }
        }
      }

      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith("file:")) {
        track(fileURLToPath(stripUrlQueryAndHash(url)));
      }
      return next(url, context);
    },
  });

  try {
    return (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  } finally {
    hooks.deregister();
  }
}
