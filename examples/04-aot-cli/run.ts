import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compileSchemaFile } from "../../src/cli.ts";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-example-cli-"));
try {
  const inputPath = path.resolve("examples/04-aot-cli/order.schema.ts");
  const outPath = path.join(tmpDir, "order.gen.ts");

  await compileSchemaFile(inputPath, outPath, {
    targetEngine: typeof Bun !== "undefined" ? "bun" : "v8",
    runtimeImport: path.resolve("src/runtime/index.ts"),
  });

  const mod = (await import(outPath)) as {
    mode: string;
    decodeOrder: (v: unknown) => { ok: boolean; value?: unknown };
    stringifyOrder: (v: unknown) => string;
  };

  const decoded = mod.decodeOrder({
    id: "550e8400-e29b-41d4-a716-446655440000",
    email: "alice@example.org",
    qty: "4",
    createdAt: "2026-06-01T10:00:00.000Z",
    ignoredExtra: "stripped",
  });

  console.log("Execution mode:", mod.mode);
  console.log("Decoded AOT order:", decoded);
  if (decoded.ok) {
    console.log("AOT stringify:", mod.stringifyOrder(decoded.value));
  }
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
