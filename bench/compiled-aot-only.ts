import { runSuite } from "./_harness.ts";
import * as AOT from "./workloads.gen.ts";

const N = 64;
const statuses = ["pending", "paid", "shipped"] as const;

const orderPool = Array.from({ length: N }, (_, i) => {
  const o: Record<string, unknown> = {
    id: `ord-${10000 + i}-xyz`,
    status: statuses[i % 3]!,
    amount: i * 199 + 10,
  };
  if (i % 2 === 0) o.note = `Customer note #${i}`;
  return o;
});

const nestedPool = Array.from({ length: N }, (_, i) => ({
  requestId: `req-${i}`,
  timestamp: 1700000000 + i,
  user: {
    id: i + 1,
    name: `User ${i}`,
    active: i % 2 === 0,
    address: {
      country: "US",
      city: "San Francisco",
      zip: "94107",
      street: `${100 + i} Market St`,
    },
  },
  items: Array.from({ length: 10 }, (_, j) => ({
    sku: `sku-${j}`,
    qty: j + 1,
    price: (j + 1) * 199,
    discount: j % 3 === 0 ? 10 : 0,
  })),
}));

const unionPool = Array.from({ length: N }, (_, i) => ({
  kind: `ev_${i % 20}`,
  seq: i,
  payload: `msg-${i}`,
}));

const bigCleanArray = Array.from({ length: 1000 }, (_, i) => ({
  id: `ord-${100000 + i}-xyz`,
  status: statuses[i % 3]!,
  amount: i * 42 + 1,
  active: i % 2 === 0,
  createdAt: "2026-12-26T06:00:00.000Z",
}));

await runSuite({ name: "BUN NATIVE AOT BINARY: Real Compiler Output", batchSize: N }, [
  {
    name: "COMPILED isOrder()",
    fn: () => {
      let c = 0;
      for (let i = 0; i < N; i++) if (AOT.isOrder(orderPool[i])) c++;
      return c;
    },
  },
  {
    name: "COMPILED decodeOrder(strip)",
    fn: () => {
      let c = 0;
      for (let i = 0; i < N; i++) {
        const r = AOT.decodeOrder(orderPool[i]);
        if (r.ok) c += r.value.amount;
      }
      return c;
    },
  },
  {
    name: "COMPILED isNestedPayload(49 fields)",
    fn: () => {
      let c = 0;
      for (let i = 0; i < N; i++) if (AOT.isNestedPayload(nestedPool[i])) c++;
      return c;
    },
  },
  {
    name: "COMPILED isUnion20()",
    fn: () => {
      let c = 0;
      for (let i = 0; i < N; i++) if (AOT.isUnion20(unionPool[i])) c++;
      return c;
    },
  },
]);

await runSuite(
  { name: "BUN NATIVE AOT BINARY: 1,000-Item Array Stringify", batchSize: 1, timeMs: 300 },
  [
    {
      name: "COMPILED stringifyCleanOrderArray()",
      fn: () => AOT.stringifyCleanOrderArray(bigCleanArray).length,
    },
    {
      name: "Native JSON.stringify()",
      fn: () => JSON.stringify(bigCleanArray).length,
    },
  ],
);
