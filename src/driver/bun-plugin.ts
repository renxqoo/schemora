import fs from "node:fs/promises";
import path from "node:path";
import type { BunPlugin } from "bun";
import { runBuild } from "./job.ts";
import { loaderForPath, type BundlerAotPluginOptions } from "./shared.ts";
import { mayContainCompileCall } from "./transform-source.ts";

export type BunAotPluginOptions = BundlerAotPluginOptions;

/**
 * Native Bun AOT plugin for `Bun.build` (including standalone executables via
 * `compile: { outfile, aot: true }`) and `bunfig.toml` dev-runtime preload.
 * Note: the `bun compile` CLI does not run JS plugins; use `Bun.build({ compile: { aot: true }, plugins: [...] })`
 * or pre-generate `.gen.ts` files with the `schemora` CLI before running `bun compile`.
 * Supports BOTH:
 * 1. Dedicated schema modules via `?aot` (`import { isOrder } from "./order.schema.ts?aot"`)
 * 2. In-file `s.compile(...)` calls.
 */
export function schemoraBunPlugin(opts: BunAotPluginOptions = {}): BunPlugin {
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
        const { code } = await runBuild({
          kind: "module",
          file: args.path,
          options: {
            targetEngine: "bun",
            ...opts,
            schemaModuleImport: args.path,
            ts: false,
          },
        });
        return {
          contents: code,
          loader: "js",
        };
      });

      if (opts.transformInFile !== false) {
        build.onLoad({ filter: /\.(?:[cm]?[jt]sx?)$/ }, async (args) => {
          if (args.path.includes("node_modules")) return undefined;
          const source = await fs.readFile(args.path, "utf8");
          if (!mayContainCompileCall(source)) return undefined;
          const res = await runBuild({
            kind: "transform",
            source,
            file: args.path,
            options: { targetEngine: "bun", ...opts },
          });
          if (res === null) return undefined;
          return {
            contents: res.code,
            loader: loaderForPath(args.path),
          };
        });
      }
    },
  };
}
