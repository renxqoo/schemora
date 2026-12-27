import { s } from "../../src/index.ts";

export const OrderSchema = s.object({
  id: s.uuid(),
  email: s.email(),
  qty: s.codec.intString({ min: 1 }),
  createdAt: s.codec.isoDateTime(),
});
