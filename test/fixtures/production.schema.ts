import { s, type Schema } from "../../src/index.ts";

export class CustomBox {
  readonly label: string;
  constructor(label: string) {
    this.label = label;
  }
}

export const IntersectionObjectSchema = s.intersection(
  s.object({
    id: s.string({ format: "ulid" }),
    createdAt: s.codec.isoDateTime(),
  }),
  s.object({
    ip: s.string({ format: "ipv4" }),
    ipv6: s.string({ format: "ipv6" }).optional(),
  }),
);

export const IntersectionScalarSchema = s.intersection(
  s.string({ startsWith: "usr_", min: 8 }),
  s.string({ endsWith: "_v1", includes: "admin" }),
);

export const CollectionsAndClassSchema = s.object({
  tags: s.set(s.string({ min: 1 }), { min: 1, max: 5 }),
  scores: s.map(s.string({ min: 1 }), s.number({ int: true, min: 0 }), { min: 1, max: 5 }),
  payload: s.instanceOf(Uint8Array),
  box: s.instanceOf(CustomBox),
});

export const CatchReadonlyBrandSchema = s
  .object({
    userId: s.string({ format: "ulid" }).brand<"UserId">(),
    role: s.enum(["admin", "user"]).catch("user"),
    retries: s.number({ int: true, min: 0 }).catch(() => 3),
    token: s.string({ format: "base64" }),
  })
  .readonly();

export const BoundedPropsSchema = s.object(
  {
    a: s.number().optional(),
    b: s.number().optional(),
    c: s.number().optional(),
  },
  { extraKeys: "passthrough", minProps: 1, maxProps: 2 },
);

export const BoundedRecordSchema = s.record(s.string({ min: 1 }), s.number({ int: true }), {
  minProps: 1,
  maxProps: 3,
});

export const ChecksPipelineSchema = s.object({
  slug: s
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => v.length >= 1, { id: "nonEmpty" })
    .refine((v) => v.startsWith("app-"), { id: "startsWith_app" })
    .refine((v) => v.endsWith("-prod"), { id: "endsWith_prod" })
    .refine((v) => v.includes("core"), { id: "includes_core" }),
  count: s.int32({ exclusiveMin: 0 }),
  flags: s.uint32(),
  delta: s.number({ exclusiveMax: 0 }),
  cap: s.number({ max: 0 }),
  upper: s.string().toUpperCase(),
});

export interface DeepNode {
  readonly id: number;
  readonly next: DeepNode | null;
}

export const DeepRecursiveSchema: Schema<DeepNode> = s.recursive<DeepNode>(
  (self) =>
    s.object({
      id: s.number({ int: true }),
      next: self.nullable(),
    }),
  "DeepNode",
);

export const NestedEncodeErrorSchema = s.object(
  {
    orderId: s.string({ format: "uuid" }),
    createdAt: s.codec.isoDateTime(),
    meta: s.object({
      ledgerId: s.codec.bigintString(),
    }),
    items: s.array(
      s.object({
        sku: s.string({ min: 1 }),
        unitPrice: s.codec.numberString(),
      }),
      { min: 1 },
    ),
  },
  { extraKeys: "reject" },
);
