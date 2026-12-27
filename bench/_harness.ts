import { appendFileSync } from "node:fs";
import { Bench } from "tinybench";

export interface SuiteOptions {
  readonly name: string;
  readonly batchSize?: number;
  readonly timeMs?: number;
  readonly warmupMs?: number;
}

export interface BenchEntry {
  readonly name: string;
  readonly fn: () => number;
}

// Global sink to prevent V8 TurboFan / JSC FTL dead-code elimination.
export let GLOBAL_SINK = 0;

export function runtimeLabel(): string {
  const g = globalThis as {
    Bun?: { version: string };
    process?: { versions?: { node?: string; v8?: string } };
  };
  if (g.Bun) {
    return `Bun ${g.Bun.version} (JSC)`;
  }
  return `Node ${g.process?.versions?.node ?? "unknown"} (V8 ${g.process?.versions?.v8 ?? "?"})`;
}

export async function runSuite(opts: SuiteOptions, entries: readonly BenchEntry[]): Promise<void> {
  const batchSize = opts.batchSize ?? 64;
  const round = Number(process.env.BENCH_ROUND ?? 0);
  if (!Number.isSafeInteger(round) || round < 0) throw new Error("Invalid benchmark round");
  const offset = round % entries.length;
  const ordered = [...entries.slice(offset), ...entries.slice(0, offset)];
  const bench = new Bench({
    throws: true,
    time: opts.timeMs ?? 250,
    warmupTime: opts.warmupMs ?? 80,
  });

  for (const entry of ordered) {
    bench.add(entry.name, () => {
      GLOBAL_SINK ^= entry.fn();
    });
  }

  await bench.run();

  const rows = bench.tasks.map((t) => {
    const res = t.result;
    if (!res || res.state !== "completed") {
      throw new Error(`Incomplete benchmark ${t.name}`);
    }
    // res.latency.mean is in ms per batch
    const nsPerOp = (res.latency.mean * 1_000_000) / batchSize;
    const opsPerSec = 1_000_000_000 / nsPerOp;
    return {
      name: t.name,
      nsPerOp,
      opsPerSec,
      rme: res.latency.rme,
    };
  });

  rows.sort(
    (a, b) =>
      entries.findIndex((e) => e.name === a.name) - entries.findIndex((e) => e.name === b.name),
  );
  if (process.env.BENCH_JSONL) {
    appendFileSync(
      process.env.BENCH_JSONL,
      JSON.stringify({
        runtime: runtimeLabel(),
        round,
        suite: opts.name,
        batchSize,
        rows,
        sink: GLOBAL_SINK,
      }) + "\n",
    );
  }
  const baseline = rows[0]?.nsPerOp ?? 1;

  console.log(`\n=== ${opts.name} [${runtimeLabel()}] (batch=${batchSize}) ===`);
  const nameWidth = Math.max(24, ...rows.map((r) => r.name.length)) + 2;
  console.log(
    `${"Benchmark".padEnd(nameWidth)}${"ns/op".padStart(10)}${"M ops/s".padStart(11)}${"vs #1".padStart(10)}${"±RME".padStart(9)}`,
  );
  console.log("-".repeat(nameWidth + 40));

  for (const row of rows) {
    const ratio = row.nsPerOp / baseline;
    const ratioStr = ratio === 1 ? "1.00x" : `${ratio.toFixed(2)}x`;
    console.log(
      `${row.name.padEnd(nameWidth)}${row.nsPerOp.toFixed(2).padStart(10)}${(row.opsPerSec / 1_000_000).toFixed(2).padStart(11)}${ratioStr.padStart(10)}${`${row.rme.toFixed(1)}%`.padStart(9)}`,
    );
  }
}
