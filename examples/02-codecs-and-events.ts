import { s } from "../src/index.ts";

const Order = s.object({
  orderId: s.codec.bigintString(),
  qty: s.codec.intString({ min: 1 }),
  createdAt: s.codec.isoDateTime(),
  meta: s.codec.jsonString(s.object({ source: s.nonEmpty() })),
});

const order = Order.parse({
  orderId: "90071992547409931",
  qty: "3",
  createdAt: "2026-06-01T10:00:00.000Z",
  meta: '{"source":"web"}',
});

console.log("Decoded domain order:", order);
console.log("Encoded back to wire:", Order.encode(order));
console.log("Checked JSON stringify:", Order.validateStringify(order));

// Custom bidirectional codec
const OrderNo = s.codec({
  name: "orderNo",
  wire: s.string({ pattern: /^ORD-\d+$/ }),
  domain: s.safeInt({ min: 1 }),
  decode: (text) => Number(text.slice(4)),
  encode: (id) => `ORD-${id}`,
});
console.log("Custom codec round-trip:", OrderNo.parse("ORD-42"), OrderNo.encode(42));

// Discriminated union
const AppEvent = s.discriminatedUnion("kind", [
  s.object({ kind: s.literal("paid"), orderId: s.uuid(), cents: s.safeInt({ min: 1 }) }),
  s.object({ kind: s.literal("refunded"), orderId: s.uuid(), reason: s.nonEmpty() }),
]);
console.log(
  "Event decode:",
  AppEvent.decode({
    kind: "paid",
    orderId: "550e8400-e29b-41d4-a716-446655440000",
    cents: 1999,
  }),
);

// Recursive tree with built-in depth guard
interface CategoryTree {
  readonly name: string;
  readonly children: readonly CategoryTree[];
}
const CategorySchema = s.recursive<CategoryTree>(
  (self) => s.object({ name: s.nonEmpty(), children: self.array() }),
  "CategoryTree",
);
console.log(
  "Recursive tree valid:",
  CategorySchema.is({ name: "Root", children: [{ name: "Leaf", children: [] }] }),
);
