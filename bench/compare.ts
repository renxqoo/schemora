import { z } from "zod";
import * as v from "valibot";
import { type as ark } from "arktype";
import { Type } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import {
  arkOrder,
  tbOrder,
  valibotOrder,
  arkNested,
  tbNested,
  valibotNested,
  orderDecoders,
  checkoutDecoders,
  http,
} from "./adapters.ts";
import {
  orderPool,
  nestedPool,
  unionPool,
  invalidOrderPool,
  inboundOrders,
  checkoutPool,
  rejectedCheckout,
  httpPool,
  pagePool,
  pageDomain,
  eventPool,
} from "./workloads.data.ts";
import { OrderSchema, PageSchema, Union20Schema, NestedPayloadSchema } from "./workloads.schema.ts";
import { AOT, measure, unwrap } from "./business.ts";

const zodUnionMembers = Array.from({ length: 20 }, (_, k) =>
  z.object({ kind: z.literal(`ev_${k}`), seq: z.number().int(), payload: z.string() }),
);
const zodFirst = zodUnionMembers[0]!;
const zodUnion20 = z.discriminatedUnion("kind", [zodFirst, ...zodUnionMembers.slice(1)]);

const valibotUnionMembers = Array.from({ length: 20 }, (_, k) =>
  v.object({
    kind: v.literal(`ev_${k}`),
    seq: v.pipe(v.number(), v.integer()),
    payload: v.string(),
  }),
);
const valibotUnion20 = v.variant("kind", [
  valibotUnionMembers[0]!,
  ...valibotUnionMembers.slice(1),
]);

interface ArkAllows {
  allows(data: unknown): boolean;
  or(def: unknown): ArkAllows;
}
let arkUnion20: ArkAllows = ark({
  kind: "'ev_0'",
  seq: "number.integer",
  payload: "string",
});
for (let k = 1; k < 20; k++) {
  arkUnion20 = arkUnion20.or({ kind: `'ev_${k}'`, seq: "number.integer", payload: "string" });
}

const tbUnion20 = TypeCompiler.Compile(
  Type.Union(
    Array.from({ length: 20 }, (_, k) =>
      Type.Object({ kind: Type.Literal(`ev_${k}`), seq: Type.Integer(), payload: Type.String() }),
    ),
  ),
);

const guards = (pool: unknown[]) => pool.map(() => true);
const denied = (pool: unknown[]) => pool.map(() => null);
await measure(
  "order.guard",
  orderPool,
  guards(orderPool),
  {
    Ref: OrderSchema.is,
    AOT: AOT.isOrder,
    ArkType: (x) => arkOrder.allows(x),
    TypeBox: (x) => tbOrder.Check(x),
    Valibot: (x) => v.is(valibotOrder, x),
  },
  Number,
);
await measure("order.decode", inboundOrders, orderPool, orderDecoders, (r) => r?.amount ?? 0);
await measure("order.reject", invalidOrderPool, denied(invalidOrderPool), orderDecoders, (r) =>
  Number(r === null),
);
await measure(
  "checkout.guard",
  nestedPool,
  guards(nestedPool),
  {
    Ref: NestedPayloadSchema.is,
    AOT: AOT.isNestedPayload,
    ArkType: (x) => arkNested.allows(x),
    TypeBox: (x) => tbNested.Check(x),
    Valibot: (x) => v.is(valibotNested, x),
  },
  Number,
);
await measure(
  "checkout.decode",
  checkoutPool,
  nestedPool,
  checkoutDecoders,
  (r) => r?.items[9]?.qty ?? 0,
);
await measure(
  "checkout.reject",
  rejectedCheckout,
  denied(rejectedCheckout),
  checkoutDecoders,
  (r) => Number(r === null),
);

const encoder = new TextEncoder();
await measure(
  "checkout.http",
  httpPool,
  nestedPool.map((row, i) =>
    encoder.encode(
      i % 16 === 0
        ? '{"error":"invalid_order"}'
        : JSON.stringify({ requestId: row.requestId, total: 199 * 385 - 40 }),
    ),
  ),
  Object.fromEntries(Object.entries(checkoutDecoders).map(([name, fn]) => [name, http(fn)])),
  (bytes) => bytes.length,
);
await measure(
  "events.guard",
  unionPool,
  guards(unionPool),
  {
    Ref: Union20Schema.is,
    AOT: AOT.isUnion20,
    ArkType: (x) => arkUnion20.allows(x),
    TypeBox: (x) => tbUnion20.Check(x),
    Valibot: (x) => v.is(valibotUnion20, x),
  },
  Number,
);
const events = eventPool.map(({ kind, seq, payload }) => ({ kind, seq, payload }));
await measure(
  "events.decode",
  eventPool,
  events,
  {
    Ref: (x) => unwrap(Union20Schema.decode(x)),
    AOT: (x) => unwrap(AOT.decodeUnion20(x)),
    Zod: (x) => zodUnion20.safeParse(x).data ?? null,
    Valibot: (x) => {
      const r = v.safeParse(valibotUnion20, x);
      return r.success ? r.output : null;
    },
  },
  (r) => r?.seq ?? 0,
);
await measure(
  "events.encode",
  events.map(Union20Schema.parse),
  events,
  {
    Ref: (x) => unwrap(Union20Schema.encode(x)),
    AOT: (x) => unwrap(AOT.encodeUnion20(x)),
  },
  (r) => r?.seq ?? 0,
);
const digits = /^-?(?:0|[1-9]\d*)$/;
const intQuery = (max: number) =>
  z.codec(z.string().regex(digits), z.int().min(1).max(max), { decode: Number, encode: String });
const zPage = z.object({
  page: intQuery(Number.MAX_SAFE_INTEGER),
  limit: intQuery(100).default(20),
});
const intParam = (max: number) =>
  v.pipe(
    v.string(),
    v.regex(digits),
    v.transform(Number),
    v.safeInteger(),
    v.minValue(1),
    v.maxValue(max),
  );
const vPage = v.object({
  page: intParam(Number.MAX_SAFE_INTEGER),
  limit: v.optional(intParam(100), "20"),
});
await measure(
  "query.decode",
  pagePool,
  pageDomain,
  {
    Ref: (x) => unwrap(PageSchema.decode(x)),
    AOT: (x) => unwrap(AOT.decodePage(x)),
    Zod: (x) => zPage.safeParse(x).data ?? null,
    Valibot: (x) => {
      const r = v.safeParse(vPage, x);
      return r.success ? r.output : null;
    },
  },
  (r) => (r ? r.page + r.limit : 0),
);
await measure(
  "query.encode",
  pageDomain,
  pageDomain.map((x) => ({ page: String(x.page), limit: String(x.limit) })),
  {
    Ref: (x) => unwrap(PageSchema.encode(x)),
    AOT: (x) => unwrap(AOT.encodePage(x)),
    Zod: (x) => zPage.safeEncode(x).data ?? null,
  },
  (r) => r?.page.length ?? 0,
);
await measure(
  "query.stringifyChecked",
  pageDomain,
  pageDomain.map((x) => JSON.stringify({ page: String(x.page), limit: String(x.limit) })),
  {
    Ref: (x) => unwrap(PageSchema.validateStringify(x)),
    AOT: (x) => unwrap(AOT.validateStringifyPage(x)),
    Zod: (x) => {
      const r = zPage.safeEncode(x);
      return r.success ? JSON.stringify(r.data) : null;
    },
  },
  (r) => r?.length ?? 0,
);
