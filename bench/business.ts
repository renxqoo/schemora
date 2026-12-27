import { deepStrictEqual } from "node:assert";
import type { Result } from "schemora";
import { runSuite } from "./_harness.ts";
import * as bun from "./workloads.gen.ts";
import * as node from "./workloads.v8.gen.ts";

export const AOT = typeof Bun === "undefined" ? node : bun;
export function unwrap<T>(result: Result<T>): T | null {
  return result.ok ? result.value : null;
}

// Compare whole values before timing. Benchmarks return only a small checksum.
export async function measure<Input, Output>(
  name: string,
  pool: readonly Input[],
  expected: readonly unknown[],
  operations: Record<string, (input: Input) => Output>,
  consume: (value: Output) => number,
) {
  if (pool.length === 0 || expected.length !== pool.length)
    throw new Error("Incomplete benchmark oracle");
  const original = structuredClone(pool);
  const entries = Object.entries(operations).map(([library, op]) => {
    for (const [i, x] of pool.entries())
      deepStrictEqual(op(x), expected[i], `${name} / ${library} / sample ${i}`);
    deepStrictEqual(pool, original, `${name} / ${library} mutated a workload`);
    return {
      name: library,
      fn: () => {
        let n = 0;
        for (let i = 0; i < pool.length; i++) n += consume(op(pool[i]!));
        return n;
      },
    };
  });
  if (process.env.BENCH_VERIFY === "1") return;
  await runSuite({ name, batchSize: pool.length, timeMs: 150, warmupMs: 75 }, entries);
}
