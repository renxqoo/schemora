// Fixed local client and server in the same process. Includes client overhead,
// socket handling and verification. Compare adapters only within one runtime.
import { createServer } from "node:http";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { runtimeLabel } from "./_harness.ts";
import { checkoutDecoders, receipt } from "./adapters.ts";
import { httpPool, nestedPool } from "./workloads.data.ts";

const round = Number(process.env.BENCH_ROUND ?? 0);
const entries = Object.entries(checkoutDecoders);
const count = 32768,
  concurrency = 8,
  warmup = 4096;
const expected = nestedPool.map(({ requestId }, i) =>
  i % 16 === 0 ? '{"error":"invalid_order"}' : JSON.stringify({ requestId, total: 199 * 385 - 40 }),
);
for (let k = 0; k < entries.length; k++) {
  const [name, decode] = entries[(round + k) % entries.length]!;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const order = decode(JSON.parse(body));
      if (!order) {
        res.statusCode = 422;
        res.end('{"error":"invalid_order"}');
        return;
      }
      res.end(receipt(order));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("No server port");
    const url = `http://127.0.0.1:${addr.port}/checkout`;
    async function run(total: number) {
      const samples = new Float64Array(total);
      let next = 0;
      const start = performance.now();
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (next < total) {
            const i = next++;
            const row = i % httpPool.length;
            const t = performance.now();
            const response = await fetch(url, {
              method: "POST",
              body: httpPool[row]!,
              headers: { "content-type": "application/json" },
            });
            const text = await response.text();
            samples[i] = performance.now() - t;
            if (text !== expected[row] || response.status !== (row % 16 === 0 ? 422 : 200))
              throw Error(`${name} response ${row}`);
          }
        }),
      );
      const rps = (total * 1000) / (performance.now() - start);
      samples.sort();
      return {
        rps,
        p50: samples[Math.ceil(0.5 * total) - 1],
        p95: samples[Math.ceil(0.95 * total) - 1],
        p99: samples[Math.ceil(0.99 * total) - 1],
      };
    }
    await run(warmup);
    const result = {
      runtime: runtimeLabel(),
      round,
      name,
      count,
      concurrency,
      warmup,
      ...(await run(count)),
    };
    console.log(result);
    if (process.env.BENCH_HTTP)
      appendFileSync(process.env.BENCH_HTTP, JSON.stringify(result) + "\n");
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
