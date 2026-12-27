export const N = 64;
export const reId = /^[a-z0-9-]+$/;
const statuses = ["pending", "paid", "shipped"] as const;

export const orderPool = Array.from({ length: N }, (_, i) => {
  const o: Record<string, unknown> = {
    id: `ord-${10000 + i}-xyz`,
    status: statuses[i % 3]!,
    amount: i * 199 + 10,
  };
  if (i % 2 === 0) o.note = `Customer note #${i}`;
  return o;
});

export const nestedPool = Array.from({ length: N }, (_, i) => ({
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

export const unionPool = Array.from({ length: N }, (_, i) => ({
  kind: `ev_${i % 20}`,
  seq: i,
  payload: `msg-${i}`,
}));

export const cleanPool = Array.from({ length: N }, (_, i) => ({
  id: `ord-${10000 + i}-xyz`,
  status: statuses[i % 3]!,
  amount: i * 199 + 10,
  active: i % 2 === 0,
  createdAt: "2026-12-26T06:00:00.000Z",
}));

export const bigCleanArray = Array.from({ length: 1000 }, (_, i) => ({
  id: `ord-${100000 + i}-xyz`,
  status: statuses[i % 3]!,
  amount: i * 42 + 1,
  active: i % 2 === 0,
  createdAt: "2026-12-26T06:00:00.000Z",
}));

// Rotate a single invalid field per input so the cold-path benchmark never
// times successful decoding, and covers every field in equal proportions.
const mutations = [
  { id: "INVALID_ID!" },
  { status: "unknown_status" },
  { amount: -5 },
  { note: 12345 },
];
export const invalidOrderPool = orderPool.map((order, i) => ({
  ...order,
  ...mutations[i % mutations.length],
}));

export const inboundOrders = orderPool.map((order, i) => ({
  ...order,
  internalMemo: `trace-${i}`,
}));
export const checkoutPool = nestedPool.map((row, i) => ({
  ...row,
  traceId: `trace-${i}`,
  user: { ...row.user, internalId: i + 77 },
  items: row.items.map((item) => ({ ...item, stock: 10 })),
}));
export const rejectedCheckout = checkoutPool.map((row) => ({
  ...row,
  items: row.items.map((item, i) => (i === row.items.length - 1 ? { ...item, qty: 0 } : item)),
}));
export const httpPool = checkoutPool.map((row, i) =>
  JSON.stringify(i % 16 === 0 ? rejectedCheckout[i] : row),
);
export const pagePool = orderPool.map((_, i) =>
  i % 2 === 0 ? { page: String(i + 1) } : { page: String(i + 1), limit: String(i + 2) },
);
export const pageDomain = orderPool.map((_, i) => ({
  page: i + 1,
  limit: i % 2 === 0 ? 20 : i + 2,
}));
export const eventPool = unionPool.map((e, i) => ({
  ...e,
  trace: i,
  payload: `event ${i} "支付"\n`,
}));
export const mixedPool = cleanPool.map((row, i) => {
  const note = [`客服备注🚚 ${i}`, 'Quoted "hello"\nline2 \\ path', `Simple ASCII note ${i}`][
    i % 4
  ];
  return note === undefined ? row : { ...row, note };
});
