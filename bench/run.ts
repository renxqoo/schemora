import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const rounds = Number(process.argv[2] ?? 5);
if (!Number.isInteger(rounds) || rounds < 1) throw Error("Pass a positive integer round count");
const output = mkdtempSync(resolve(tmpdir(), "schemora-runs-"));
const micro = resolve(output, "timings.jsonl");
const http = resolve(output, "http.jsonl");
console.log("Writing raw measurements to", output);
for (let round = 0; round < rounds; round++) {
  for (const engine of round % 2 === 0 ? ["bun", "node"] : ["node", "bun"]) {
    console.log("Round", round + 1, engine);
    // One process per runtime and test type. Never benchmark two tasks in parallel.
    for (const suite of ["compiled-bench", "http"]) {
      const run = spawnSync(engine, [`bench/${suite}.ts`], {
        encoding: "utf8",
        env: {
          ...process.env,
          BENCH_ROUND: String(round),
          BENCH_VERIFY: "0",
          BENCH_JSONL: micro,
          BENCH_HTTP: http,
        },
      });
      if (run.status !== 0) throw run.error ?? new Error(run.stderr);
    }
  }
}

function records<T>(file: string): T[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as T);
}
const results = new Map<string, number[]>();
function save(runtime: string, suite: string, name: string, n: number) {
  const key = [runtime.split(" ")[0], suite, name].join("\t");
  if (!Number.isFinite(n) || n <= 0) throw Error("Invalid timing for " + key);
  const group = results.get(key) ?? [];
  group.push(n);
  results.set(key, group);
}
for (const { runtime, suite, rows } of records<{
  runtime: string;
  suite: string;
  rows: { name: string; nsPerOp: number }[];
}>(micro)) {
  for (const { name, nsPerOp } of rows) save(runtime, suite, name, nsPerOp);
}
for (const { runtime, name, rps, p95 } of records<{
  runtime: string;
  name: string;
  rps: number;
  p95: number;
}>(http)) {
  save(runtime, "HTTP req/s", name, rps);
  save(runtime, "HTTP p95 ms", name, p95);
}
console.log("runtime\tsuite (ns/op unless indicated)\tadapter\tmedian\tmin\tmax");
for (const [key, values] of results) {
  if (values.length !== rounds) throw Error("Missing timing for " + key);
  values.sort((a, b) => a - b);
  const p = Math.floor(rounds / 2);
  const median = (values[p]! + values[rounds - 1 - p]!) / 2;
  console.log(key, [median, values[0]!, values[rounds - 1]!].map((n) => n.toFixed(3)).join("\t"));
}
