import { s } from "../../src/index.ts";

export interface CategoryTree {
  readonly name: string;
  readonly children: readonly CategoryTree[];
}

export const CreateOrderV2Schema = s
  .object({
    id: s.uuid({ message: "订单 ID 必须为合法 UUID" }).describe("订单唯一标识"),
    email: s.email({ max: 254, message: "请输入合法邮箱地址" }).describe("客户邮箱"),
    note: s.string({ max: 200 }).trim().optional().describe("订单备注"),
    quantity: s
      .int({ min: 1, max: 9999, message: "购买数量必须在 1 到 9999 之间" })
      .describe("购买数量"),
    role: s.enum(["admin", "member", "guest"], { message: "角色只能为 admin/member/guest" }),
    createdAt: s.codec.isoDateTime().describe("创建时间戳（ISO 8601）"),
    page: s.coerce.int({ min: 1, max: 100 }).default(1),
    range: s
      .object({
        start: s.codec.isoDateTime(),
        end: s.codec.isoDateTime(),
      })
      .refine((v) => v.end.getTime() > v.start.getTime(), {
        path: ["end"],
        message: "结束时间必须晚于开始时间",
      }),
  })
  .strict()
  .meta({
    title: "CreateOrderRequest",
    description: "创建订单请求载荷",
    examples: [{ id: "550e8400-e29b-41d4-a716-446655440000" }],
  });

export const UpdateOrderV2Schema = CreateOrderV2Schema.omit(["id", "createdAt", "range"])
  .partial()
  .extend({ reason: s.nonEmpty({ message: "修改原因不能为空" }) })
  .strict();

export const AddressWhenSchema = s.when(
  { country: s.literal("US") },
  {
    then: {
      country: s.literal("US"),
      state: s.string({ length: 2, message: "美国州代码需为 2 位" }),
      zip: s.string({ pattern: /^\d{5}$/, message: "美国邮编需为 5 位数字" }),
    },
    else: {
      country: s.string({ length: 2 }),
      postalCode: s.nonEmpty({ message: "邮政编码不能为空" }),
    },
  },
);

export const CategoryRecursiveSchema = s.recursive<CategoryTree>(
  (self) =>
    s.object({
      name: s.nonEmpty({ message: "分类名不能为空" }),
      children: self.array(),
    }),
  "CategoryTree",
);

export const WebhookPayloadSchema = s.object({
  eventId: s.uuid(),
  enabled: s.coerce.boolean(),
  publishDate: s.codec.isoDate(),
  retryCount: s.codec.intString({ min: 0, max: 10 }),
  dataJson: s.codec.jsonString(
    s.object({
      action: s.enum(["created", "updated"]),
      targetId: s.nonEmpty(),
    }),
  ),
});
