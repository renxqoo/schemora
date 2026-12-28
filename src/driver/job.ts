import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { emitSchemasModule, type MultiSchemaEmitOptions } from "../compiler/codegen/emit-module.ts";
import type { CompileWarning } from "../compiler/mid/types.ts";
import { isSchemaValue } from "../ir/schema-value.ts";
import { loadFreshSchemaModule } from "./module-loader.ts";
import { hasCandidateCompileCall } from "./source-scan.ts";
import { transformInFileCompile } from "./transform-source.ts";
import {
  formatDiagnostic,
  type AotCompileOptions,
  type AotDiagnostic,
  type InFileTransformResult,
} from "./types.ts";

export type Job =
  | { kind: "module"; file: string; options: MultiSchemaEmitOptions }
  | { kind: "transform"; file: string; source: string; options: AotCompileOptions };

export interface LoadedModule {
  code: string;
  watchFiles: string[];
}

type Output = LoadedModule | InFileTransformResult | null;

export type Reply =
  | { kind: "warning"; name: string; warnings: readonly CompileWarning[] }
  | { kind: "diagnostic"; diagnostic: AotDiagnostic }
  | { kind: "done"; result: Output };

const MAX_CONCURRENT_WORKERS = Math.max(1, Math.min(os.availableParallelism(), 4));
let activeWorkers = 0;
const pendingWorkerSlots: Array<() => void> = [];

function acquireWorkerSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT_WORKERS) {
    activeWorkers++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    pendingWorkerSlots.push(() => {
      activeWorkers++;
      resolve();
    });
  });
}

function releaseWorkerSlot(): void {
  activeWorkers--;
  const next = pendingWorkerSlots.shift();
  if (next !== undefined) next();
}

const EXEC_ARGV_WITH_VALUE = new Set(["--input-type", "-e", "--eval", "-p", "--print"]);
const EXEC_ARGV_EXACT = new Set(["--expose-gc", "-i", "--interactive"]);

export function sanitizeExecArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (EXEC_ARGV_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (EXEC_ARGV_EXACT.has(arg)) continue;
    if (
      arg.startsWith("--input-type=") ||
      arg.startsWith("--eval=") ||
      arg.startsWith("--print=") ||
      arg.startsWith("--inspect") ||
      arg.startsWith("--debug-port")
    ) {
      if (
        (arg === "--inspect-port" || arg === "--debug-port") &&
        i + 1 < argv.length &&
        !argv[i + 1]!.startsWith("-")
      ) {
        i++;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function pickCloneableCompileOptions(opts: AotCompileOptions): AotCompileOptions {
  return {
    ...(opts.runtimeImport !== undefined ? { runtimeImport: opts.runtimeImport } : {}),
    ...(opts.coreImport !== undefined ? { coreImport: opts.coreImport } : {}),
    ...(opts.schemaImport !== undefined ? { schemaImport: opts.schemaImport } : {}),
    ...(opts.targetEngine !== undefined ? { targetEngine: opts.targetEngine } : {}),
    ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    ...(opts.rejectReDoS !== undefined ? { rejectReDoS: opts.rejectReDoS } : {}),
    ...(opts.strictAot !== undefined ? { strictAot: opts.strictAot } : {}),
  };
}

function buildCloneableJob(job: Job): Job {
  if (job.kind === "module") {
    return {
      kind: "module",
      file: job.file,
      options: {
        ...pickCloneableCompileOptions(job.options),
        schemaModuleImport: job.options.schemaModuleImport,
        ...(job.options.ts !== undefined ? { ts: job.options.ts } : {}),
      },
    };
  }
  return {
    kind: "transform",
    file: job.file,
    source: job.source,
    options: pickCloneableCompileOptions(job.options),
  };
}

function resolveWorkerEntry(): URL {
  const sameDirJs = new URL("./worker.js", import.meta.url);
  if (sameDirJs.protocol === "file:" && fsSync.existsSync(sameDirJs)) return sameDirJs;

  const splitDriverJs = new URL("./driver/worker.js", import.meta.url);
  if (splitDriverJs.protocol === "file:" && fsSync.existsSync(splitDriverJs)) return splitDriverJs;

  const sameDirTs = new URL("./worker.ts", import.meta.url);
  if (sameDirTs.protocol === "file:" && fsSync.existsSync(sameDirTs)) return sameDirTs;

  return new URL("./driver/worker.js", import.meta.resolve("schemora"));
}

export async function execute(job: Job): Promise<Output> {
  if (job.kind === "transform") return transformInFileCompile(job.source, job.file, job.options);
  const files = new Set<string>();
  const mod = await loadFreshSchemaModule(job.file, files);
  if (!Object.values(mod).some(isSchemaValue)) throw Error(`No exported schemas in ${job.file}`);
  return { code: emitSchemasModule(mod, job.options), watchFiles: [...files] };
}

export function runBuild(job: Extract<Job, { kind: "module" }>): Promise<LoadedModule>;
export function runBuild(
  job: Extract<Job, { kind: "transform" }>,
): Promise<InFileTransformResult | null>;
export async function runBuild(job: Job): Promise<Output> {
  if (job.kind === "transform") {
    const sourceDir = path.dirname(path.resolve(job.file));
    if (!hasCandidateCompileCall(job.source, sourceDir, job.options.coreImport)) {
      return null;
    }
  }

  if (typeof Bun !== "undefined") return execute(job);

  // Node's ESM cache is process-lifetime. Evaluate and emit in a disposable
  // isolate (bounded by a lightweight semaphore) so neither schemas nor
  // captured callbacks escape across rebuilds (I35).
  const { onWarning, onDiagnostic } = job.options;
  const workerData = buildCloneableJob(job);

  await acquireWorkerSlot();
  let worker: Worker | undefined;
  const ignoreError = () => {};
  try {
    const entry = resolveWorkerEntry();
    worker = new Worker(entry, {
      workerData,
      execArgv: sanitizeExecArgv(process.execArgv),
    });

    return await new Promise<Output>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        worker!.off("exit", onExit);
        worker!.off("message", onMessage);
        worker!.on("error", ignoreError);
        worker!.off("error", onError);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onExit = (code: number) => {
        cleanup();
        reject(Error(`Schemora build worker exited without a result (${code})`));
      };
      const onMessage = (m: Reply) => {
        try {
          if (m.kind === "warning") {
            onWarning?.(m.name, m.warnings);
          } else if (m.kind === "diagnostic") {
            if (onDiagnostic) onDiagnostic(m.diagnostic);
            else if (m.diagnostic.level !== "info") console.warn(formatDiagnostic(m.diagnostic));
          } else {
            cleanup();
            resolve(m.result);
          }
        } catch (error) {
          cleanup();
          reject(error instanceof Error ? error : Error(String(error)));
        }
      };

      worker!.once("error", onError);
      worker!.once("exit", onExit);
      worker!.on("message", onMessage);
    });
  } finally {
    try {
      await worker?.terminate();
    } finally {
      worker?.off("error", ignoreError);
      releaseWorkerSlot();
    }
  }
}
