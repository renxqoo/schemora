import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-example-aot-"));
try {
  const entry = path.join(tmpDir, "order.ts");
  const outDir = path.join(tmpDir, "out");

  await fs.writeFile(
    entry,
    `import { s } from ${JSON.stringify(path.resolve("dist/index.js"))};

export const Order = s.compile(
  s.object({
    id: s.uuid(),
    email: s.email(),
    qty: s.codec.intString({ min: 1 }),
    createdAt: s.codec.isoDateTime(),
  }),
  { methods: ["decode"], strictAot: true },
);
`,
    "utf8",
  );

  const built = await Bun.build({
    entrypoints: [entry],
    outdir: outDir,
    target: "browser",
    minify: true,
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

  const outFile = path.join(outDir, "order.js");
  const code = await fs.readFile(outFile, "utf8");
  const gzipped = gzipSync(code);

  const { Order } = (await import(outFile)) as {
    Order: { mode: string; decode: (v: unknown) => { ok: boolean; value?: unknown } };
  };

  console.log("Compiled mode:", Order.mode);
  console.log(`Bundle size: ${code.length} B minified / ${gzipped.length} B gzip`);
  console.log(
    "Decoded:",
    Order.decode({
      id: "550e8400-e29b-41d4-a716-446655440000",
      email: "alice@example.org",
      qty: "2",
      createdAt: "2026-06-01T10:00:00.000Z",
    }),
  );
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
