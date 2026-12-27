import { Worker } from "node:worker_threads";
import type { CompileWarning } from "../compiler/mid/analyze.ts";
import { emitSchemasModule, type MultiSchemaEmitOptions } from "./compile-module.ts";
import { isSchemaValue } from "../ir/schema-value.ts";
import { loadFreshSchemaModule, type AotCompileOptions, type AotDiagnostic } from "./shared.ts";
import { transformInFileCompile, type InFileTransformResult } from "./transform-source.ts";

export type Job =
  | { kind: "module"; file: string; options: MultiSchemaEmitOptions }
  | { kind: "transform"; file: string; source: string; options: AotCompileOptions };
interface LoadedModule {
  code: string;
  watchFiles: string[];
}
type Output = LoadedModule | InFileTransformResult | null;
export type Reply =
  | { kind: "warning"; name: string; warnings: readonly CompileWarning[] }
  | { kind: "diagnostic"; diagnostic: AotDiagnostic }
  | { kind: "done"; result: Output };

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
  if (typeof Bun !== "undefined") return execute(job);
  // Node's ESM cache is process-lifetime. Evaluate and emit in the same
  // disposable isolate so neither schemas nor captured callbacks escape.
  const { onWarning, onDiagnostic, ...options } = job.options;
  const entry = new URL("./driver/worker.js", import.meta.resolve("schemora"));
  const worker = new Worker(entry, {
    workerData: { ...job, options },
    execArgv: process.execArgv.filter((x) => !x.startsWith("--input-type") && x !== "--expose-gc"),
  });
  try {
    return await new Promise<Output>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", (code) =>
        reject(Error("Schemora build worker exited without a result (" + code + ")")),
      );
      worker.on("message", (m: Reply) => {
        try {
          if (m.kind === "warning") onWarning?.(m.name, m.warnings);
          else if (m.kind === "diagnostic") {
            if (onDiagnostic) onDiagnostic(m.diagnostic);
            else if (m.diagnostic.level !== "info")
              console.warn(
                `[schemora AOT ${m.diagnostic.level}] ${m.diagnostic.file}: ${m.diagnostic.message}`,
              );
          } else resolve(m.result);
        } catch (error) {
          reject(error instanceof Error ? error : Error(String(error)));
        }
      });
    });
  } finally {
    await worker.terminate();
  }
}
