#!/usr/bin/env node
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { runBuild } from "./driver/job.ts";
import path from "node:path";
import { type AotCompileOptions } from "./driver/shared.ts";

export type CompileSchemaFileOptions = AotCompileOptions;

export async function compileSchemaFile(
  inputPath: string,
  outputPath: string,
  opts?: CompileSchemaFileOptions,
): Promise<string> {
  const absInput = path.resolve(inputPath);
  const absOutput = path.resolve(outputPath);
  const src = await fs.stat(absInput);
  const dest = await fs.stat(absOutput).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  if (dest && src.dev === dest.dev && src.ino === dest.ino)
    throw new Error("Input and output refer to the same file");

  let relSchemaImport = path.relative(path.dirname(absOutput), absInput).replace(/\\/g, "/");
  if (!relSchemaImport.startsWith(".")) relSchemaImport = `./${relSchemaImport}`;

  const isTs = absOutput.endsWith(".ts") || absOutput.endsWith(".mts");
  const { code } = await runBuild({
    kind: "module",
    file: absInput,
    options: {
      schemaModuleImport: relSchemaImport,
      ...opts,
      ts: isTs,
    },
  });

  await fs.mkdir(path.dirname(absOutput), { recursive: true });
  const pending = `${absOutput}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(pending, code, { encoding: "utf8", flag: "wx" });
    await fs.rename(pending, absOutput);
  } finally {
    await fs.rm(pending, { force: true });
  }
  return code;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const usage =
    "Usage: schemora <input.schema.ts> <output.gen.ts> [--v8|--bun] [--max-depth=N] [--reject-redos]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    process.exit(0);
  }
  const positional: string[] = [];
  let targetEngine: "auto" | "bun" | "v8" = "auto";
  let maxDepth: number | undefined;
  let rejectReDoS = false;

  for (const arg of args) {
    if (arg === "--v8") {
      targetEngine = "v8";
    } else if (arg === "--bun") {
      targetEngine = "bun";
    } else if (arg === "--reject-redos") {
      rejectReDoS = true;
    } else if (arg.startsWith("--max-depth=")) {
      const parsed = Number(arg.slice("--max-depth=".length));
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        console.error(`Invalid --max-depth value: ${arg}`);
        process.exit(1);
      }
      maxDepth = parsed;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  const [input, output] = positional;
  if (!input || !output || positional.length !== 2) {
    console.error(usage);
    process.exit(1);
  }

  await compileSchemaFile(input, output, {
    targetEngine,
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    rejectReDoS,
    onWarning: (name, warns) => {
      for (const w of warns) {
        console.warn(`[schemora warning] ${name}${w.path ? `.${w.path}` : ""}: ${w.message}`);
      }
    },
  });

  console.log(
    `Compiled ${input} -> ${output} (target=${targetEngine}${maxDepth !== undefined ? `, maxDepth=${maxDepth}` : ""})`,
  );
}
