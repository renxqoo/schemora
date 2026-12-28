import { parentPort, workerData } from "node:worker_threads";
import { execute, type Job, type Reply } from "./job.ts";
import type { AotDiagnostic } from "./types.ts";

function formatUncloneableValue(value: unknown): string {
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") {
    return value.name ? `[Function: ${value.name}]` : "[Function]";
  }
  if (typeof value === "object" && value !== null) {
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) return json;
    } catch {
      // circular or throwing getter
    }
    return Object.prototype.toString.call(value);
  }
  return "[uncloneable cause]";
}

function sanitizeCause(cause: unknown, depth = 0): unknown {
  if (
    cause === undefined ||
    cause === null ||
    typeof cause === "string" ||
    typeof cause === "number" ||
    typeof cause === "boolean" ||
    typeof cause === "bigint"
  ) {
    return cause;
  }

  if (cause instanceof Error) {
    try {
      return structuredClone(cause);
    } catch {
      const nextCause =
        depth < 4 && cause.cause !== undefined ? sanitizeCause(cause.cause, depth + 1) : undefined;
      const safe = new Error(
        cause.message,
        nextCause !== undefined ? { cause: nextCause } : undefined,
      );
      safe.name = cause.name;
      if (cause.stack !== undefined) safe.stack = cause.stack;
      return safe;
    }
  }

  try {
    return structuredClone(cause);
  } catch {
    return formatUncloneableValue(cause);
  }
}

function sanitizeDiagnostic(diagnostic: AotDiagnostic): AotDiagnostic {
  if (diagnostic.cause === undefined) return diagnostic;
  return {
    ...diagnostic,
    cause: sanitizeCause(diagnostic.cause),
  };
}

const job = workerData as Job;
function send(m: Reply): void {
  parentPort!.postMessage(m);
}

job.options = {
  ...job.options,
  onWarning: (name, warnings) => send({ kind: "warning", name, warnings }),
  onDiagnostic: (diagnostic) =>
    send({ kind: "diagnostic", diagnostic: sanitizeDiagnostic(diagnostic) }),
};

try {
  const rawResult = await execute(job);
  const result =
    rawResult !== null && "diagnostics" in rawResult && rawResult.diagnostics.length > 0
      ? { ...rawResult, diagnostics: rawResult.diagnostics.map(sanitizeDiagnostic) }
      : rawResult;
  send({ kind: "done", result });
} catch (err) {
  const safeErr = sanitizeCause(err);
  throw safeErr instanceof Error ? safeErr : new Error(String(safeErr));
}
