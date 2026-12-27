import { decodeOrder, isOrder, stringifyOrder } from "./workloads.v8.gen.ts";
import { orderPool } from "./workloads.data.ts";

let acc = 0;
for (let iter = 0; iter < 500_000; iter++) {
  const item = orderPool[iter % orderPool.length]!;
  if (isOrder(item)) acc++;
  const res = decodeOrder(item);
  if (res.ok) acc += stringifyOrder(res.value).length;
}
console.log("deopt-check completed, acc =", acc);
