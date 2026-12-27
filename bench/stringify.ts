import fastJson, { type ObjectSchema } from "fast-json-stringify";
import { bigCleanArray, cleanPool, mixedPool } from "./workloads.data.ts";
import { CleanOrderArraySchema, CleanOrderSchema, MixedOrderSchema } from "./workloads.schema.ts";
import { AOT, measure, unwrap } from "./business.ts";

const order = {
  type: "object",
  properties: {
    id: { type: "string" },
    status: { type: "string" },
    amount: { type: "integer" },
    active: { type: "boolean" },
    createdAt: { type: "string" },
  },
  required: ["id", "status", "amount", "active", "createdAt"],
} satisfies ObjectSchema;
const clean = fastJson(order);
const mixed = fastJson({ ...order, properties: { ...order.properties, note: { type: "string" } } });
const bulk = fastJson({ type: "array", items: order });
const json = (x: unknown) => JSON.stringify(x);
const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;
await measure(
  "response.order",
  cleanPool,
  cleanPool.map(json),
  {
    Ref: CleanOrderSchema.stringify,
    AOT: AOT.stringifyCleanOrder,
    fastJson: clean,
    Native: json,
  },
  bytes,
);
await measure(
  "response.mixed",
  mixedPool,
  mixedPool.map(json),
  {
    Ref: MixedOrderSchema.stringify,
    AOT: AOT.stringifyMixedOrder,
    fastJson: mixed,
    Native: json,
  },
  bytes,
);
await measure(
  "response.bulk",
  [bigCleanArray],
  [json(bigCleanArray)],
  {
    Ref: CleanOrderArraySchema.stringify,
    AOT: AOT.stringifyCleanOrderArray,
    fastJson: bulk,
    Native: json,
  },
  bytes,
);
await measure(
  "response.checked",
  mixedPool,
  mixedPool.map(json),
  {
    Ref: (x) => unwrap(MixedOrderSchema.validateStringify(x)),
    AOT: (x) => unwrap(AOT.validateStringifyMixedOrder(x)),
  },
  (s) => (s === null ? 0 : bytes(s)),
);
