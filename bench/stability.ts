// Run as an independent process with explicit GC. Keep only bounded counters
// and compare every response with the request that produced it.
import { createServer } from "node:http";
import { once } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { deepStrictEqual, ok } from "node:assert";
import { s, flattenIssues, type InferIn, type InferOut } from "schemora";
import { makeStandard } from "schemora/runtime";
import { asyncSchema } from "schemora/async";
import { checkoutPool, nestedPool } from "./workloads.data.ts";
import { CheckoutSchema } from "./workloads.schema.ts";
import { AOT } from "./business.ts";

const seconds = Number(process.env.SOAK_SECONDS ?? 300);
const clients = Number(process.env.SOAK_CLIENTS ?? 24);
ok(Number.isFinite(seconds) && seconds >= 1, "SOAK_SECONDS must be at least 1");
ok(Number.isSafeInteger(clients) && clients > 0, "SOAK_CLIENTS must be positive");
const bun = typeof Bun !== "undefined";
const runtime = bun ? "bun" : "node";
const collect = bun ? () => Bun.gc(true) : globalThis.gc;
if (!collect) throw Error("Start Node with --expose-gc");
type Order = InferOut<typeof CheckoutSchema>;
const generated = {
  decode: AOT.decodeCheckout,
  "~standard": makeStandard<InferIn<typeof CheckoutSchema>, Order>(AOT.decodeCheckout),
};
const plans = [CheckoutSchema, generated].map((contract) =>
  asyncSchema(contract).refine(
    async (order) => {
      await tick();
      return !order.requestId.endsWith("-busy");
    },
    { message: "Reserved", path: ["requestId"] },
  ),
);
const rejected = "items[9].qty";
const server = createServer((req, res) => {
  void (async () => {
    try {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const data = JSON.parse(body) as unknown;
      const [r, a] = await Promise.all(plans.map((p) => p.decode(data)));
      deepStrictEqual(a, r);
      if (!r!.ok) {
        res.statusCode = 422;
        res.end(JSON.stringify(flattenIssues(r!.issues).fieldErrors));
        return;
      }
      const order = r!.value;
      const row = Number(order.requestId.split("-")[1]) % nestedPool.length;
      deepStrictEqual(order, { ...nestedPool[row], requestId: order.requestId });
      const json = CheckoutSchema.validateStringify(order);
      deepStrictEqual(AOT.validateStringifyCheckout(order), json);
      ok(json.ok);
      res.end(json.value);
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  })();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("No bound server");
  const url = `http://127.0.0.1:${addr.port}/checkout`;
  const samples: { heap: number; rss: number }[] = [];
  let sent = 0,
    valid = 0,
    invalid = 0,
    busy = 0;
  async function client(until: number, signal: AbortSignal) {
    do {
      const id = sent++;
      const row = id % checkoutPool.length;
      const source = checkoutPool[row]!;
      const bad = id % 8 === 0,
        taken = id % 8 === 1;
      const requestId = `req-${id}${taken ? "-busy" : ""}`;
      const payload = {
        ...source,
        requestId,
        items: bad ? source.items.with(9, { ...source.items[9]!, qty: 0 }) : source.items,
      };
      const response = await fetch(url, { method: "POST", body: JSON.stringify(payload), signal });
      const text = await response.text();
      if (response.status !== (bad || taken ? 422 : 200))
        throw Error(`${id}: ${response.status} ${text}`);
      deepStrictEqual(
        JSON.parse(text),
        bad
          ? { [rejected]: ["must be at least 1"] }
          : taken
            ? { requestId: ["Reserved"] }
            : { ...nestedPool[row], requestId },
      );
      if (bad) invalid++;
      else if (taken) busy++;
      else valid++;
    } while (performance.now() < until);
  }
  const windowCount = Math.max(4, Math.ceil(seconds / 10));
  const windowMs = (seconds * 1000) / windowCount;
  const start = performance.now();
  for (let i = 0; i < windowCount; i++) {
    const until = performance.now() + windowMs;
    const signal = AbortSignal.timeout(Math.ceil(windowMs) + 10000);
    await Promise.all(Array.from({ length: clients }, () => client(until, signal)));
    // Short-lived schemas exercise the interpreter caches as well as reused plans.
    for (let j = 0; j < 256; j++) {
      const event = s.union([s.object({ tag: s.literal(j) }), s.object({ tag: s.literal(j + 1) })]);
      ok(event.is({ tag: j }) && !event.is({ tag: j + 2 }));
    }
    await tick();
    collect();
    await tick();
    collect();
    const { heapUsed: heap, rss } = process.memoryUsage();
    samples.push({ heap, rss });
    console.log(
      JSON.stringify({
        runtime,
        clients,
        window: i + 1,
        seconds: (performance.now() - start) / 1000,
        sent,
        valid,
        invalid,
        busy,
        heap,
        rss,
      }),
    );
  }
  ok(sent === valid + busy + invalid && valid > 0 && invalid > 0 && busy > 0);
  const mid = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  const span = Math.max(1, Math.floor(windowCount / 4));
  function growth(key: "heap" | "rss") {
    const values = samples.map((s) => s[key]);
    return mid(values.slice(-span)) - mid(values.slice(1, 1 + span));
  }
  const heapGrowth = growth("heap"),
    rssGrowth = growth("rss");
  console.log(
    JSON.stringify({
      runtime,
      clients,
      seconds,
      sent,
      valid,
      invalid,
      busy,
      heapGrowth,
      rssGrowth,
    }),
  );
  ok(heapGrowth < 16 * 1024 ** 2, "retained heap grew by 16 MiB");
  ok(rssGrowth < 128 * 1024 ** 2, "RSS grew by 128 MiB");
} finally {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}
