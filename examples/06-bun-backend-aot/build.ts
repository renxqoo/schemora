import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";

// Dual-layer AOT build:
// 1. `schemoraBunPlugin({ strictAot: true })` compiles every `s.compile(...)` into specialized zero-eval code.
// 2. `compile: { outfile, aot: true }` compiles the Bun backend into a standalone native executable.
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-example-backend-"));
try {
  const outfile = path.join(tmpDir, "backend-server");
  const entry = path.resolve("examples/06-bun-backend-aot/server.ts");

  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    compile: { outfile, aot: true },
    plugins: [
      schemoraBunPlugin({
        strictAot: true,
        coreImport: path.resolve("dist/index.js"),
        runtimeImport: path.resolve("dist/runtime/index.js"),
      }),
    ],
  });

  if (!built.success) {
    throw new Error(built.logs.map(String).join("\n"));
  }

  const run = Bun.spawnSync([outfile], { stdout: "inherit", stderr: "inherit" });
  if (run.exitCode !== 0) {
    throw new Error(`Compiled backend exited with code ${run.exitCode}`);
  }
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
