#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBuild } from "./driver/job.ts";
import type { AotCompileOptions } from "./driver/types.ts";

export type CompileSchemaFileOptions = AotCompileOptions;

const BACKSLASH_RE = /\\/g;
const USAGE =
  "Usage: schemora <input.schema.ts> <output.gen.ts> [--v8|--bun] [--max-depth=N] [--reject-redos]";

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
  if (dest && src.dev === dest.dev && src.ino === dest.ino) {
    throw new Error("Input and output refer to the same file");
  }

  let relSchemaImport = path.relative(path.dirname(absOutput), absInput).replace(BACKSLASH_RE, "/");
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

function parseMaxDepth(raw: string, display: string): number {
  if (raw.trim().length === 0) {
    console.error(`Invalid --max-depth value: ${display}`);
    process.exit(1);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    console.error(`Invalid --max-depth value: ${display}`);
    process.exit(1);
  }
  return parsed;
}

const CLI_ENTRY_EXTS = ["", ".js", ".mjs", ".cjs", ".ts", ".mts"] as const;

function resolveEntryRealpath(entryPath: string): string | null {
  const resolved = path.resolve(entryPath);
  for (const ext of CLI_ENTRY_EXTS) {
    try {
      return fsSync.realpathSync(`${resolved}${ext}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
  }
  return null;
}

function isDirectCliExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const entryReal = resolveEntryRealpath(entry);
    if (entryReal === null) return false;
    return entryReal === fsSync.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function runCli(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }

  const positional: string[] = [];
  let targetEngine: "auto" | "bun" | "v8" = "auto";
  let maxDepth: number | undefined;
  let rejectReDoS = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--v8") {
      targetEngine = "v8";
    } else if (arg === "--bun") {
      targetEngine = "bun";
    } else if (arg === "--reject-redos") {
      rejectReDoS = true;
    } else if (arg === "--max-depth") {
      const next = args[++i];
      if (next === undefined) {
        console.error("Invalid --max-depth value: missing number");
        process.exit(1);
      }
      maxDepth = parseMaxDepth(next, `--max-depth ${next}`);
    } else if (arg.startsWith("--max-depth=")) {
      maxDepth = parseMaxDepth(arg.slice("--max-depth=".length), arg);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  const [input, output] = positional;
  if (!input || !output || positional.length !== 2) {
    console.error(USAGE);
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

if (isDirectCliExecution()) {
  try {
    await runCli(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[schemora] ${message}`);
    process.exit(1);
  }
}
