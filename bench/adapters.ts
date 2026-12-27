import { z } from "zod";
import * as v from "valibot";
import { type as ark } from "arktype";
import { Type } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import * as EffectExit from "effect/Exit";
import * as EffectSchema from "effect/Schema";
import { reId } from "./workloads.data.ts";
import { OrderSchema, CheckoutSchema } from "./workloads.schema.ts";
import { AOT, unwrap } from "./business.ts";
const zodOrder = z.object({
  id: z.string().min(1).max(36).regex(reId),
  status: z.enum(["pending", "paid", "shipped"]),
  amount: z.number().int().min(0),
  note: z.string().max(200).optional(),
});

const valibotOrder = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(36), v.regex(reId)),
  status: v.picklist(["pending", "paid", "shipped"]),
  amount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  note: v.optional(v.pipe(v.string(), v.maxLength(200))),
});

const arkOrder = ark({
  id: /^[a-z0-9-]{1,36}$/,
  status: "'pending' | 'paid' | 'shipped'",
  amount: "number.integer >= 0",
  "note?": "string <= 200",
});

const tbOrder = TypeCompiler.Compile(
  Type.Object({
    id: Type.String({ minLength: 1, maxLength: 36, pattern: "^[a-z0-9-]+$" }),
    status: Type.Union([Type.Literal("pending"), Type.Literal("paid"), Type.Literal("shipped")]),
    amount: Type.Integer({ minimum: 0 }),
    note: Type.Optional(Type.String({ maxLength: 200 })),
  }),
);

const effOrder = EffectSchema.Struct({
  id: EffectSchema.String.check(
    EffectSchema.isMinLength(1),
    EffectSchema.isMaxLength(36),
    EffectSchema.isPattern(reId),
  ),
  status: EffectSchema.Literals(["pending", "paid", "shipped"]),
  amount: EffectSchema.Int.check(EffectSchema.isGreaterThanOrEqualTo(0)),
  note: EffectSchema.optionalKey(EffectSchema.String.check(EffectSchema.isMaxLength(200))),
});
const effDecodeOrder = EffectSchema.decodeUnknownExit(effOrder);

const zodNested = z.object({
  requestId: z.string().min(1),
  timestamp: z.number().int().min(0),
  user: z.object({
    id: z.number().int().min(1),
    name: z.string().min(1),
    active: z.boolean(),
    address: z.object({
      country: z.string().length(2),
      city: z.string().min(1),
      zip: z.string().min(3),
      street: z.string().min(1),
    }),
  }),
  items: z
    .array(
      z.object({
        sku: z.string().min(1),
        qty: z.number().int().min(1),
        price: z.number().int().min(0),
        discount: z.number().int().min(0),
      }),
    )
    .min(1)
    .max(100),
});

const valibotNested = v.object({
  requestId: v.pipe(v.string(), v.minLength(1)),
  timestamp: v.pipe(v.number(), v.integer(), v.minValue(0)),
  user: v.object({
    id: v.pipe(v.number(), v.integer(), v.minValue(1)),
    name: v.pipe(v.string(), v.minLength(1)),
    active: v.boolean(),
    address: v.object({
      country: v.pipe(v.string(), v.length(2)),
      city: v.pipe(v.string(), v.minLength(1)),
      zip: v.pipe(v.string(), v.minLength(3)),
      street: v.pipe(v.string(), v.minLength(1)),
    }),
  }),
  items: v.pipe(
    v.array(
      v.object({
        sku: v.pipe(v.string(), v.minLength(1)),
        qty: v.pipe(v.number(), v.integer(), v.minValue(1)),
        price: v.pipe(v.number(), v.integer(), v.minValue(0)),
        discount: v.pipe(v.number(), v.integer(), v.minValue(0)),
      }),
    ),
    v.minLength(1),
    v.maxLength(100),
  ),
});

const arkNested = ark({
  requestId: "string >= 1",
  timestamp: "number.integer >= 0",
  user: {
    id: "number.integer >= 1",
    name: "string >= 1",
    active: "boolean",
    address: {
      country: "string == 2",
      city: "string >= 1",
      zip: "string >= 3",
      street: "string >= 1",
    },
  },
  items: ark({
    sku: "string >= 1",
    qty: "number.integer >= 1",
    price: "number.integer >= 0",
    discount: "number.integer >= 0",
  })
    .array()
    .atLeastLength(1)
    .atMostLength(100),
});

const tbNested = TypeCompiler.Compile(
  Type.Object({
    requestId: Type.String({ minLength: 1 }),
    timestamp: Type.Integer({ minimum: 0 }),
    user: Type.Object({
      id: Type.Integer({ minimum: 1 }),
      name: Type.String({ minLength: 1 }),
      active: Type.Boolean(),
      address: Type.Object({
        country: Type.String({ minLength: 2, maxLength: 2 }),
        city: Type.String({ minLength: 1 }),
        zip: Type.String({ minLength: 3 }),
        street: Type.String({ minLength: 1 }),
      }),
    }),
    items: Type.Array(
      Type.Object({
        sku: Type.String({ minLength: 1 }),
        qty: Type.Integer({ minimum: 1 }),
        price: Type.Integer({ minimum: 0 }),
        discount: Type.Integer({ minimum: 0 }),
      }),
      { minItems: 1, maxItems: 100 },
    ),
  }),
);

const arkStrip = arkOrder.onUndeclaredKey("delete");
const arkCheckout = arkNested.onDeepUndeclaredKey("delete");
const orderDecoders = {
  Ref: (x: unknown) => unwrap(OrderSchema.decode(x)),
  AOT: (x: unknown) => unwrap(AOT.decodeOrder(x)),
  ArkType: (x: unknown) => {
    const r = arkStrip(x);
    return r instanceof ark.errors ? null : r;
  },
  Zod: (x: unknown) => zodOrder.safeParse(x).data ?? null,
  Valibot: (x: unknown) => {
    const r = v.safeParse(valibotOrder, x);
    return r.success ? r.output : null;
  },
  Effect: (x: unknown) => {
    const r = effDecodeOrder(x);
    return EffectExit.isSuccess(r) ? r.value : null;
  },
};
const checkoutDecoders = {
  Ref: (x: unknown) => unwrap(CheckoutSchema.decode(x)),
  AOT: (x: unknown) => unwrap(AOT.decodeCheckout(x)),
  ArkType: (x: unknown) => {
    const r = arkCheckout(x);
    return r instanceof ark.errors ? null : r;
  },
  Zod: (x: unknown) => zodNested.safeParse(x).data ?? null,
  Valibot: (x: unknown) => {
    const r = v.safeParse(valibotNested, x);
    return r.success ? r.output : null;
  },
};

// Consume the receipt and all line items after parsing and projection.
// Return an actual UTF-8 JSON response or a fixed rejection body.
const encoder = new TextEncoder();
export function receipt(order: NonNullable<ReturnType<typeof checkoutDecoders.Ref>>) {
  return JSON.stringify({
    requestId: order.requestId,
    total: order.items.reduce((sum, row) => sum + row.qty * row.price - row.discount, 0),
  });
}

function http(decode: typeof checkoutDecoders.Ref) {
  return (body: string) => {
    const order = decode(JSON.parse(body));
    return encoder.encode(order ? receipt(order) : '{"error":"invalid_order"}');
  };
}

export {
  arkOrder,
  tbOrder,
  valibotOrder,
  arkNested,
  tbNested,
  valibotNested,
  orderDecoders,
  checkoutDecoders,
  http,
};
