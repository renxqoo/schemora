import { runSuite } from "./_harness.ts";

import { N, bigCleanArray as bigArray, nestedPool } from "./workloads.data.ts";
import { isNestedPayload, stringifyCleanOrderArray } from "./workloads.gen.ts";
type OrderClean = (typeof bigArray)[number];

function strLinearConcat(arr: readonly OrderClean[]): string {
  const len = arr.length;
  if (len === 0) return "[]";
  let v = arr[0]!;
  let out =
    '[{"id":"' +
    v.id +
    '","status":"' +
    v.status +
    '","amount":' +
    v.amount +
    ',"active":' +
    v.active +
    ',"createdAt":"' +
    v.createdAt +
    '"}';
  for (let i = 1; i < len; i++) {
    v = arr[i]!;
    out +=
      ',{"id":"' +
      v.id +
      '","status":"' +
      v.status +
      '","amount":' +
      v.amount +
      ',"active":' +
      v.active +
      ',"createdAt":"' +
      v.createdAt +
      '"}';
  }
  return out + "]";
}

function strTemplateConcat(arr: readonly OrderClean[]): string {
  const len = arr.length;
  if (len === 0) return "[]";
  let v = arr[0]!;
  let out = `[{"id":"${v.id}","status":"${v.status}","amount":${v.amount},"active":${v.active},"createdAt":"${v.createdAt}"}`;
  for (let i = 1; i < len; i++) {
    v = arr[i]!;
    out += `,{"id":"${v.id}","status":"${v.status}","amount":${v.amount},"active":${v.active},"createdAt":"${v.createdAt}"}`;
  }
  return out + "]";
}

function strPreallocJoin(arr: readonly OrderClean[]): string {
  const len = arr.length;
  if (len === 0) return "[]";
  const parts = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const v = arr[i]!;
    parts[i] =
      `{"id":"${v.id}","status":"${v.status}","amount":${v.amount},"active":${v.active},"createdAt":"${v.createdAt}"}`;
  }
  return "[" + parts.join(",") + "]";
}

function strChunkedJoin(arr: readonly OrderClean[]): string {
  const len = arr.length;
  if (len === 0) return "[]";
  const chunks: string[] = [];
  let buf = "";
  for (let i = 0; i < len; i++) {
    const v = arr[i]!;
    const item = `{"id":"${v.id}","status":"${v.status}","amount":${v.amount},"active":${v.active},"createdAt":"${v.createdAt}"}`;
    buf = i === 0 ? "[" + item : buf + "," + item;
    if ((i & 31) === 31) {
      chunks.push(buf);
      buf = "";
    }
  }
  if (buf.length > 0) chunks.push(buf);
  chunks.push("]");
  return chunks.join("");
}

const refJson = JSON.stringify(bigArray);
if (stringifyCleanOrderArray(bigArray) !== refJson)
  throw new Error("Generated serializer mismatch");
if (strLinearConcat(bigArray) !== refJson) throw new Error("strLinearConcat mismatch");
if (strTemplateConcat(bigArray) !== refJson) throw new Error("strTemplateConcat mismatch");
if (strPreallocJoin(bigArray) !== refJson) throw new Error("strPreallocJoin mismatch");
if (strChunkedJoin(bigArray) !== refJson) throw new Error("strChunkedJoin mismatch");

await runSuite(
  { name: "Deep Probe 1: 1,000-Item Array Stringify Strategies", batchSize: 1, timeMs: 350 },
  [
    {
      name: "Generated stringifyCleanOrderArray",
      fn: () => stringifyCleanOrderArray(bigArray).length,
    },
    { name: "Native JSON.stringify()", fn: () => JSON.stringify(bigArray).length },
    { name: "Prealloc Array + join(',')", fn: () => strPreallocJoin(bigArray).length },
    { name: "Chunked(32) + join('')", fn: () => strChunkedJoin(bigArray).length },
    { name: "Template literal out += `...`", fn: () => strTemplateConcat(bigArray).length },
    { name: "Linear + concat out += '...'", fn: () => strLinearConcat(bigArray).length },
  ],
);

// Array objects can have every required named property. Compare the real
// guard on valid values and on arrays supplied at different nesting levels.
const namedArrays = nestedPool.map(({ user, ...rest }, i) =>
  i % 2 === 0
    ? { ...rest, user: Object.assign([], user) }
    : { ...rest, user: { ...user, address: Object.assign([], user.address) } },
);
if (!nestedPool.every(isNestedPayload) || namedArrays.some(isNestedPayload))
  throw new Error("Unexpected nested guard result");
await runSuite(
  { name: "Deep Probe 2: generated nested guard", batchSize: N },
  [nestedPool, namedArrays].map((pool, i) => ({
    name: i === 0 ? "Valid objects" : "Named arrays in user or address",
    fn: () => {
      let n = 0;
      for (let j = 0; j < N; j++) if (isNestedPayload(pool[j])) n++;
      return n;
    },
  })),
);
