import { s, type Schema } from "../../src/index.ts";

// 1. Flat Order (used across Zod / Valibot / ArkType / TypeBox / Effect / AOT benchmarks)
export const OrderSchema = s.object(
  {
    id: s.string({ min: 1, max: 36, pattern: /^[a-z0-9-]+$/ }),
    status: s.enum(["pending", "paid", "shipped"]),
    amount: s.number({ int: true, min: 0 }),
    note: s.string({ max: 200 }).optional(),
  },
  { extraKeys: "strip" },
);

export const StrictOrderSchema = s.object(
  {
    id: s.string({ min: 1, max: 36, pattern: /^[a-z0-9-]+$/ }),
    status: s.enum(["pending", "paid", "shipped"]),
    amount: s.number({ int: true, min: 0 }),
    note: s.string({ max: 200 }).optional(),
  },
  { extraKeys: "reject" },
);

export const PassthroughOrderSchema = s.object(
  {
    id: s.string({ min: 1 }),
    amount: s.number({ int: true, min: 0 }),
  },
  { extraKeys: "passthrough" },
);

// 2. Primitives & Formats (Zod v4 + TypeBox JSON Schema Draft 2020-12)
export const FormatsAndNumericSchema = s.object({
  email: s.string({ format: "email" }),
  uuid: s.string({ format: "uuid" }),
  isoDate: s.string({ format: "iso-date" }),
  isoDateTime: s.string({ format: "iso-datetime" }),
  url: s.string({ format: "url" }),
  asciiId: s.string({ format: "ascii-id", min: 2, max: 32 }),
  exclusive: s.number({ exclusiveMin: 0, exclusiveMax: 100 }),
  stepped: s.number({ multipleOf: 0.1 }),
  safeInt: s.number({ safeInt: true }),
  flag: s.boolean(),
  nothing: s.null(),
});

// 3. Optionals, Nullables, Undefinables & Defaults
export const OptionalsAndDefaultsSchema = s.object({
  req: s.string({ min: 1 }),
  exactOpt: s.number({ int: true }).optional(),
  nullable: s.string().nullable(),
  undefinable: s.boolean().undefinable(),
  withStaticDefault: s.number({ int: true, min: 0 }).default(42),
  withFactoryDefault: s.array(s.string()).default(() => ["init"]),
});

// 4. 20-Branch Discriminated Union (Maranget Decision Tree)
const union20Branches = [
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
] as const;
export const Union20Schema = s.union(union20Branches);

// 5. Implicit & Key-Type Unions (ArkType & Typia ObjectUnionImplicit)
export const ImplicitUnionSchema = s.union([
  s.object({ email: s.string({ format: "email" }) }, { extraKeys: "reject" }),
  s.object({ phone: s.string({ pattern: /^\+\d{7,15}$/ }) }, { extraKeys: "reject" }),
]);

export const KeyTypeUnionSchema = s.union([
  s.object({ value: s.string(), label: s.string() }),
  s.object({ value: s.number({ int: true }), unit: s.string() }),
  s.object({ value: s.boolean() }),
]);

// 6. Multi-Type Union + Tuples + Records + Unique Arrays (Valibot & TypeBox)
export const MultiTypeUnionSchema = s.union([
  s.string({ min: 1 }),
  s.number({ int: true }),
  s.boolean(),
  s.null(),
  s.array(s.number()),
  s.object({ tag: s.string() }),
]);

export const TupleRestSchema = s.tuple(
  [s.string({ min: 1 }), s.number({ int: true })],
  s.boolean(),
);

export const RecordSchema = s.record(
  s.string({ pattern: /^[a-z_][a-z0-9_]*$/ }),
  s.number({ int: true, min: 0 }),
);

export const UniqueArraySchema = s.array(
  s.object({ id: s.number({ int: true }), tag: s.string() }),
  { min: 1, max: 10, unique: true },
);

// 7. Bidirectional Composable Codec (Effect Schema Round-Trip Laws)
const CentsToDollars = s.codec({
  name: "CentsToDollars",
  wire: s.number({ int: true, min: 0 }),
  domain: s.number({ min: 0 }),
  decode: (cents) => cents / 100,
  encode: (dollars) => Math.round(dollars * 100),
});

export const BidirectionalOrderSchema = s.object({
  orderId: s.string({ format: "uuid" }),
  createdAt: s.codec.isoDateTime(),
  total: CentsToDollars,
  ledgerId: s.codec.bigintString(),
  exchangeRate: s.codec.numberString(),
  note: s.string({ max: 100 }).optional(),
  items: s.array(
    s.object({
      sku: s.string({ format: "ascii-id" }),
      unitPrice: CentsToDollars,
      addedAt: s.codec.isoDateTime(),
    }),
    { min: 1 },
  ),
});

// 8. One-Way Pipeline & Custom Refinement (Valibot / Zod refine + transform)
export const PipelineTransformSchema = s
  .string({ min: 3, max: 50 })
  .refine((v) => !v.includes(" "), { id: "noSpaces", message: "must not contain spaces" })
  .transform(s.string(), (v) => v.toUpperCase(), "toUpper");

// 9. Nested Payload (49-field benchmark workload!)
export const NestedPayloadSchema = s.object(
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
          { extraKeys: "passthrough" },
        ),
      },
      { extraKeys: "passthrough" },
    ),
    items: s.array(
      s.object(
        {
          sku: s.string({ min: 1 }),
          qty: s.number({ int: true, min: 1 }),
          price: s.number({ int: true, min: 0 }),
          discount: s.number({ int: true, min: 0 }),
        },
        { extraKeys: "passthrough" },
      ),
      { min: 1, max: 100 },
    ),
  },
  { extraKeys: "passthrough" },
);

// ============================================================================
// 10. Typia Canonical Edge-Case Structures
// ============================================================================
const Point3D = s.object({ x: s.number(), y: s.number(), z: s.number() });
export const TypiaObjectSimpleSchema = s.object({
  scale: Point3D,
  position: Point3D,
  rotate: Point3D,
  pivot: Point3D,
});

export const TypiaObjectHierarchicalSchema = s.object({
  id: s.number(),
  channel: s.object({
    id: s.number(),
    code: s.string(),
    name: s.string(),
    sequence: s.number(),
    exclusive: s.boolean(),
    priority: s.number(),
    created_at: s.object({ time: s.number(), zone: s.number() }),
  }),
  member: s
    .object({
      id: s.number(),
      account: s.object({
        id: s.number(),
        code: s.string(),
        created_at: s.object({ time: s.number(), zone: s.number() }),
      }),
      enterprise: s
        .object({
          id: s.number(),
          account: s.object({
            id: s.number(),
            code: s.string(),
            created_at: s.object({ time: s.number(), zone: s.number() }),
          }),
          name: s.string(),
          grade: s.number(),
          created_at: s.object({ time: s.number(), zone: s.number() }),
        })
        .nullable(),
      emails: s.array(s.string()),
      created_at: s.object({ time: s.number(), zone: s.number() }),
      authorized: s.boolean(),
    })
    .nullable(),
  account: s.object({
    id: s.number(),
    code: s.string(),
    created_at: s.object({ time: s.number(), zone: s.number() }),
  }),
  href: s.string(),
  referrer: s.string(),
  ip: s.tuple([s.number(), s.number(), s.number(), s.number()]),
  created_at: s.object({ time: s.number(), zone: s.number() }),
});

export interface Department {
  readonly parent: Department | null;
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly sequence: number;
  readonly created_at: { readonly time: number; readonly zone: number };
}

export const TypiaObjectRecursiveSchema: Schema<Department> = s.recursive<Department>(
  (self) =>
    s.object({
      parent: self.nullable(),
      id: s.number(),
      code: s.string(),
      name: s.string(),
      sequence: s.number(),
      created_at: s.object({ time: s.number(), zone: s.number() }),
    }),
  "Department",
);

export interface Category {
  readonly children: Category[];
  readonly id: number;
  readonly code: string;
  readonly sequence: number;
  readonly created_at: { readonly time: number; readonly zone: number };
}

export const TypiaArrayRecursiveSchema: Schema<Category> = s.recursive<Category>(
  (self) =>
    s.object({
      children: s.array(self),
      id: s.number(),
      code: s.string(),
      sequence: s.number(),
      created_at: s.object({ time: s.number(), zone: s.number() }),
    }),
  "Category",
);

export const TypiaTupleHierarchicalSchema = s.tuple([
  s.boolean(),
  s.null(),
  s.number(),
  s.tuple([s.boolean(), s.null(), s.tuple([s.number(), s.tuple([s.boolean(), s.string()])])]),
  s.tuple([
    s.number(),
    s.array(s.tuple([s.string(), s.boolean(), s.array(s.tuple([s.number(), s.number()]))])),
  ]),
]);

export const TypiaObjectLiteralPropertySchema = s.object({
  "something-interesting-do-you-want?": s.string(),
  "or-something-crazy-do-you-want?": s.string(),
  $id: s.string(),
  "123": s.number({ int: true }),
  ["__proto__"]: s.string(),
  constructor: s.string(),
  toString: s.string(),
});

export const TypiaConstantAtomicUnionSchema = s.union([
  s.literal(false),
  s.literal(1),
  s.literal(2),
  s.literal("three"),
  s.literal("four"),
  s.object({ key: s.literal("key") }),
]);

// Escape-free & special stringify torture test
export const StringifyCleanSchema = s.object({
  id: s.string({ min: 1, max: 36, pattern: /^[a-z0-9-]+$/ }),
  status: s.enum(["pending", "paid", "shipped"]),
  amount: s.number({ int: true, min: 0 }),
  active: s.boolean(),
  createdAt: s.string({ format: "iso-datetime" }),
});

export const StringifyCleanArraySchema = s.array(StringifyCleanSchema);

export const StringifyMixedSchema = s.object({
  id: s.string({ format: "ascii-id" }),
  freeText: s.string(),
  optNote: s.string().optional(),
  num: s.number(),
});
