import { s } from "schemora";

export const OrderSchema = s.object(
  {
    id: s.string({ min: 1, max: 36, pattern: /^[a-z0-9-]+$/ }),
    status: s.enum(["pending", "paid", "shipped"]),
    amount: s.number({ int: true, min: 0 }),
    note: s.string({ max: 200 }).optional(),
  },
  { extraKeys: "strip" },
);

function checkout(extraKeys: "strip" | "passthrough") {
  return s.object(
    {
      requestId: s.string({ min: 1 }),
      timestamp: s.number({ int: true, min: 0 }),
      user: s.object(
        {
          id: s.number({ int: true, min: 1 }),
          name: s.string({ min: 1 }),
          active: s.boolean(),
          address: s.object(
            {
              country: s.string({ length: 2 }),
              city: s.string({ min: 1 }),
              zip: s.string({ min: 3 }),
              street: s.string({ min: 1 }),
            },
            { extraKeys },
          ),
        },
        { extraKeys },
      ),
      items: s.array(
        s.object(
          {
            sku: s.string({ min: 1 }),
            qty: s.number({ int: true, min: 1 }),
            price: s.number({ int: true, min: 0 }),
            discount: s.number({ int: true, min: 0 }),
          },
          { extraKeys },
        ),
        { min: 1, max: 100 },
      ),
    },
    { extraKeys },
  );
}
export const NestedPayloadSchema = checkout("passthrough");
export const CheckoutSchema = checkout("strip");

export const Union20Schema = s.union([
  s.object({ kind: s.literal("ev_0"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_1"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_2"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_3"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_4"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_5"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_6"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_7"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_8"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_9"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_10"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_11"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_12"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_13"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_14"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_15"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_16"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_17"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_18"), seq: s.number({ int: true }), payload: s.string() }),
  s.object({ kind: s.literal("ev_19"), seq: s.number({ int: true }), payload: s.string() }),
]);

export const CleanOrderSchema = s.object({
  id: s.string({ min: 1, max: 36, pattern: /^[a-z0-9-]+$/ }),
  status: s.enum(["pending", "paid", "shipped"]),
  amount: s.number({ int: true, min: 0 }),
  active: s.boolean(),
  createdAt: s.string({ format: "iso-datetime" }),
});

export const CleanOrderArraySchema = s.array(CleanOrderSchema);

export const MixedOrderSchema = CleanOrderSchema.extend({ note: s.string().optional() });

export const PageSchema = s.object({
  page: s.codec.intString({ min: 1 }),
  limit: s.codec.intString({ min: 1, max: 100 }).default(20),
});
