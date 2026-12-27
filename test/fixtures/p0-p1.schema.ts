import { s } from "../../src/index.ts";

export const EnvAndQuerySchema = s.object({
  port: s.coerce.int(),
  ratio: s.coerce.number(),
  debug: s.codec.stringBool(),
  enabled: s.coerce.boolean(),
  accountId: s.coerce.bigint(),
  since: s.coerce.date(),
  label: s.coerce.string(),
});

export const NewFormatsSchema = s.object({
  b64u: s.base64url(),
  jwt: s.jwt(),
  cuid: s.cuid2(),
  nano: s.nanoid(),
  color: s.hexColor(),
  mac: s.mac(),
  phone: s.e164(),
  time: s.isoTime(),
});

export const TemplateLiteralsSchema = s.object({
  orderKey: s.templateLiteral(["ord_", s.asciiId()]),
  semver: s.templateLiteral(["v", s.nonNegativeInt(), ".", s.nonNegativeInt()]),
  apiKey: s.templateLiteral(["sk_", s.enum(["live", "test"]), "_", s.nanoid()]),
});

export const PaymentXorSchema = s.xor([
  s.object({ cardLast4: s.string({ length: 4 }), expYear: s.int({ min: 2025 }) }),
  s.object({ iban: s.nonEmpty(), routing: s.nonEmpty() }),
]);

export const NullishDateSymbolJsonSchema = s.object({
  note: s.nonEmpty().nullish(),
  scheduledAt: s.date({
    min: new Date("2026-01-01T00:00:00.000Z"),
    max: new Date("2027-01-01T00:00:00.000Z"),
  }),
  tag: s.symbol(),
  metadata: s.json(),
});

export const AddressConditionalSchema = s.when(
  { country: s.literal("US") },
  {
    then: {
      country: s.literal("US"),
      state: s.string({ length: 2 }),
      zip: s.string({ pattern: /^\d{5}$/ }),
    },
    else: {
      country: s.string({ length: 2 }),
      postalCode: s.nonEmpty(),
    },
  },
);

export const AdminMfaConditionalSchema = s.when(
  { role: s.literal("admin") },
  {
    then: s.object(
      { role: s.literal("admin"), mfaToken: s.string({ length: 6 }) },
      { extraKeys: "passthrough" },
    ),
  },
);

export const DateRangeAnchoredSchema = s.object({
  range: s
    .object({
      start: s.codec.isoDateTime(),
      end: s.codec.isoDateTime(),
    })
    .refine((v) => v.end.getTime() > v.start.getTime(), {
      id: "endAfterStart",
      message: "结束时间必须晚于开始时间",
      path: ["end"],
    }),
});
