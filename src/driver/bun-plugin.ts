import type { BunPlugin } from "bun";
import { ANY_FILTER, createBundlerAotHooks } from "./plugin-core.ts";
import {
  AOT_NAMESPACE,
  AOT_SUFFIX_FILTER,
  SOURCE_FILE_FILTER,
  type BundlerAotPluginOptions,
} from "./types.ts";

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
  const hooks = createBundlerAotHooks(opts, "bun");

  return {
    name: AOT_NAMESPACE,
    setup(build) {
      build.onResolve({ filter: AOT_SUFFIX_FILTER }, (args) => hooks.resolveAot(args));

      build.onLoad({ filter: ANY_FILTER, namespace: AOT_NAMESPACE }, async (args) => {
        const res = await hooks.loadAot(args);
        return {
          contents: res.contents,
          loader: res.loader,
        };
      });

      if (opts.transformInFile !== false) {
        build.onLoad({ filter: SOURCE_FILE_FILTER, namespace: "file" }, async (args) => {
          const res = await hooks.loadInFile(args);
          if (res === null) return undefined;
          return {
            contents: res.contents,
            loader: res.loader,
          };
        });
      }
    },
  };
}
