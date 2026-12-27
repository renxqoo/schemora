import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  analyzeSchema,
  emitSchemaModule,
  isNodeStringEscapeFree,
  SchemaCompileError,
} from "../../src/compiler/index.ts";
import {
  flattenIssues,
  fromJsonSchema,
  s,
  summarizeIssues,
  toJsonSchema,
  treeifyIssues,
  type InferOut,
  type Schema,
} from "../../src/index.ts";
import { refDecode, refEncode, refIs, refStringify } from "../../src/ref/index.ts";
import * as AOT from "../fixtures/p0-p1.gen.ts";
import {
  AddressConditionalSchema,
  AdminMfaConditionalSchema,
  DateRangeAnchoredSchema,
  EnvAndQuerySchema,
  NewFormatsSchema,
  NullishDateSymbolJsonSchema,
  PaymentXorSchema,
  TemplateLiteralsSchema,
} from "../fixtures/p0-p1.schema.ts";

describe("P0 & P1 Production Additions Conformance (Ref === Compiled AOT)", () => {
  test("safe explicit coerce codecs handle query/env strings & reject JS/Zod coercion traps", () => {
    const rawEnv = {
      port: " 8080 ",
      ratio: "0.75",
      debug: "FALSE",
      enabled: "yes",
      accountId: "90071992547409931234",
      since: "2026-12-26T12:00:00.000Z",
      label: 42,
    };

    const refDec = refDecode(EnvAndQuerySchema, rawEnv);
    const aotDec = AOT.decodeEnvAndQuery(rawEnv);
    expect(refDec.ok).toBe(true);
    expect(aotDec.ok).toBe(true);
    if (refDec.ok && aotDec.ok) {
      expect(aotDec.value).toEqual(refDec.value);
      expect(aotDec.value.port).toBe(8080);
      expect(aotDec.value.ratio).toBe(0.75);
      // Anti-Zod-trap: "FALSE" MUST become false, NOT true!
      expect(aotDec.value.debug).toBe(false);
      expect(aotDec.value.enabled).toBe(true);
      expect(aotDec.value.accountId).toBe(90071992547409931234n);
      expect(aotDec.value.since).toBeInstanceOf(Date);
      expect(aotDec.value.label).toBe("42");

      // Domain guard & bidirectional encode + stringify
      expect(refIs(EnvAndQuerySchema, aotDec.value)).toBe(true);
      expect(AOT.isEnvAndQuery(aotDec.value)).toBe(true);

      const refEnc = refEncode(EnvAndQuerySchema, refDec.value);
      const aotEnc = AOT.encodeEnvAndQuery(aotDec.value);
      expect(refEnc.ok).toBe(true);
      expect(aotEnc.ok).toBe(true);
      if (refEnc.ok && aotEnc.ok) {
        expect(aotEnc.value).toEqual(refEnc.value);
        expect(aotEnc.value.debug).toBe("false");
        expect(aotEnc.value.accountId).toBe("90071992547409931234");
      }

      expect(AOT.stringifyEnvAndQuery(aotDec.value)).toBe(
        refStringify(EnvAndQuerySchema, refDec.value),
      );
    }

    // Classic JS / Zod coercion traps MUST ALL BE REJECTED!
    const traps = [
      { ...rawEnv, port: "" }, // Number("") === 0 trap!
      { ...rawEnv, port: "   " },
      { ...rawEnv, port: "80.5" }, // non-integer
      { ...rawEnv, port: null },
      { ...rawEnv, ratio: "" },
      { ...rawEnv, ratio: "NaN" },
      { ...rawEnv, ratio: "Infinity" },
      { ...rawEnv, debug: "maybe" },
      { ...rawEnv, debug: "" },
      { ...rawEnv, enabled: 2 },
      { ...rawEnv, accountId: "12.3" },
      { ...rawEnv, accountId: "" },
      { ...rawEnv, since: "" },
      { ...rawEnv, since: "not-a-date" },
      { ...rawEnv, since: Number.NaN },
      { ...rawEnv, label: null },
      { ...rawEnv, label: {} },
    ];
    for (const bad of traps) {
      expect(refDecode(EnvAndQuerySchema, bad).ok).toBe(false);
      expect(AOT.decodeEnvAndQuery(bad).ok).toBe(false);
    }
  });

  test("8 new production formats (base64url, jwt, cuid2, nanoid, hexColor, mac, e164, isoTime) + escape-free stringify", () => {
    const valid = {
      b64u: "SGVsbG8td29ybGRfMTIz",
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      cuid: "cl9ebqhxk00003b600tymydho",
      nano: "V1StGXR8_Z5jdHi6B-myT",
      color: "#ff00aa80",
      mac: "00:1A:2B:3C:4D:5E",
      phone: "+14155552671",
      time: "23:59:60Z",
    };

    expect(refIs(NewFormatsSchema, valid)).toBe(true);
    expect(AOT.isNewFormats(valid)).toBe(true);
    expect(AOT.decodeNewFormats(valid).ok).toBe(true);
    expect(AOT.stringifyNewFormats(valid)).toBe(JSON.stringify(valid));

    // Also accepts dash-separated MAC and 3-char hex color
    const altValid = { ...valid, mac: "00-1a-2b-3c-4d-5e", color: "#0f8", time: "08:30:00+08:00" };
    expect(refIs(NewFormatsSchema, altValid)).toBe(true);
    expect(AOT.isNewFormats(altValid)).toBe(true);

    const invalids = [
      { ...valid, b64u: "abc+def=" }, // standard base64 chars rejected in base64url
      { ...valid, b64u: "a" }, // invalid length 4k+1
      { ...valid, jwt: "only.two" },
      { ...valid, jwt: "a.b." }, // unsigned empty signature rejected
      { ...valid, cuid: "1l9ebqhxk00003b600tymydho" }, // must start with [a-z]
      { ...valid, cuid: "short" },
      { ...valid, nano: "too_short_id" }, // must be 21 chars
      { ...valid, color: "#12345" }, // invalid 5-hex length
      { ...valid, color: "ff00aa" }, // missing #
      { ...valid, mac: "00:1A-2B:3C:4D:5E" }, // mixed separators rejected!
      { ...valid, phone: "+014155552671" }, // cannot start with +0
      { ...valid, phone: "14155552671" }, // missing +
      { ...valid, time: "22:59:60Z" }, // invalid leap second outside 23:59 UTC!
      { ...valid, time: "24:00:00Z" },
    ];
    for (const bad of invalids) {
      expect(refIs(NewFormatsSchema, bad)).toBe(false);
      expect(AOT.isNewFormats(bad)).toBe(false);
      expect(AOT.decodeNewFormats(bad).ok).toBe(false);
    }
  });

  test("s.templateLiteral uses static parts and preserves exact TS template literal types", () => {
    const valid = {
      orderKey: "ord_abc-123" as const,
      semver: "v2.14" as const,
      apiKey: "sk_live_V1StGXR8_Z5jdHi6B-myT" as const,
    };

    // Compile-time TS template literal type verification
    type Out = InferOut<typeof TemplateLiteralsSchema>;
    const typedCheck: Out = valid;
    expect(typedCheck.orderKey).toBe("ord_abc-123");

    expect(refIs(TemplateLiteralsSchema, valid)).toBe(true);
    expect(AOT.isTemplateLiterals(valid)).toBe(true);
    expect(AOT.decodeTemplateLiterals(valid).ok).toBe(true);
    expect(AOT.stringifyTemplateLiterals(valid)).toBe(JSON.stringify(valid));

    // Escape-free proof holds on pure ASCII template literal
    expect(
      isNodeStringEscapeFree(
        s.templateLiteral(["v", s.nonNegativeInt(), ".", s.nonNegativeInt()]).__ir,
      ),
    ).toBe(true);

    for (const bad of [
      { ...valid, orderKey: "inv_abc-123" },
      { ...valid, orderKey: "ord_bad space" },
      { ...valid, semver: "v-1.2" },
      { ...valid, semver: "v1.2.3" },
      { ...valid, apiKey: "sk_staging_V1StGXR8_Z5jdHi6B-myT" },
      { ...valid, apiKey: "sk_test_short" },
    ]) {
      expect(refIs(TemplateLiteralsSchema, bad)).toBe(false);
      expect(AOT.isTemplateLiterals(bad)).toBe(false);
    }
  });

  test("s.xor enforces strict mutual exclusion (exactly 1 branch matches) in Ref & AOT", () => {
    const cardOnly = { cardLast4: "4242", expYear: 2028 };
    const bankOnly = { iban: "DE89370400440532013000", routing: "COBADEFFXXX" };
    const bothPresent = { ...cardOnly, ...bankOnly };
    const neither = { other: true };

    for (const good of [cardOnly, bankOnly]) {
      expect(refIs(PaymentXorSchema, good)).toBe(true);
      expect(AOT.isPaymentXor(good)).toBe(true);
      const rDec = refDecode(PaymentXorSchema, good);
      const aDec = AOT.decodePaymentXor(good);
      expect(rDec.ok).toBe(true);
      expect(aDec.ok).toBe(true);
      if (rDec.ok && aDec.ok) {
        expect(aDec.value).toEqual(rDec.value);
        expect(AOT.encodePaymentXor(aDec.value).ok).toBe(true);
        expect(AOT.stringifyPaymentXor(aDec.value)).toBe(
          refStringify(PaymentXorSchema, rDec.value),
        );
      }
    }

    // Both matching simultaneously MUST FAIL xor!
    expect(refIs(PaymentXorSchema, bothPresent)).toBe(false);
    expect(AOT.isPaymentXor(bothPresent)).toBe(false);
    const aBoth = AOT.decodePaymentXor(bothPresent);
    expect(aBoth.ok).toBe(false);
    if (!aBoth.ok) expect(aBoth.issues[0]?.message).toContain("multiple xor branches");

    expect(refIs(PaymentXorSchema, neither)).toBe(false);
    expect(AOT.isPaymentXor(neither)).toBe(false);

    // JSON Schema emits `oneOf`
    expect(Array.isArray(toJsonSchema(PaymentXorSchema).oneOf)).toBe(true);
  });

  test("s.nullish, s.date({ min, max }), s.symbol(), and recursive s.json() match Ref === AOT", () => {
    const sym = Symbol("audit");
    const valid = {
      note: null,
      scheduledAt: new Date("2026-06-15T00:00:00.000Z"),
      tag: sym,
      metadata: {
        active: true,
        count: 3,
        empty: null,
        nested: [{ k: "v", nums: [1, 2.5] }],
      },
    };

    expect(refIs(NullishDateSymbolJsonSchema, valid)).toBe(true);
    expect(AOT.isNullishDateSymbolJson(valid)).toBe(true);
    expect(AOT.decodeNullishDateSymbolJson(valid).ok).toBe(true);

    // s.nullish accepts undefined, null, and valid string; rejects empty string
    const withUndef = { ...valid, note: undefined };
    const withStr = { ...valid, note: "urgent" };
    expect(AOT.isNullishDateSymbolJson(withUndef)).toBe(true);
    expect(AOT.isNullishDateSymbolJson(withStr)).toBe(true);
    expect(AOT.isNullishDateSymbolJson({ ...valid, note: "" })).toBe(false);

    // s.date bounds + Invalid Date rejection + compile-time min > max check
    expect(AOT.isNullishDateSymbolJson({ ...valid, scheduledAt: new Date("invalid") })).toBe(false);
    expect(
      AOT.isNullishDateSymbolJson({ ...valid, scheduledAt: new Date("2025-12-31T23:59:59.000Z") }),
    ).toBe(false);
    expect(
      AOT.isNullishDateSymbolJson({ ...valid, scheduledAt: new Date("2027-01-01T00:00:01.000Z") }),
    ).toBe(false);
    expect(() =>
      analyzeSchema(
        s.date({
          min: new Date("2027-01-01T00:00:00.000Z"),
          max: new Date("2026-01-01T00:00:00.000Z"),
        }),
      ),
    ).toThrow(SchemaCompileError);

    // s.symbol rejects string/number
    expect(AOT.isNullishDateSymbolJson({ ...valid, tag: "audit" })).toBe(false);

    // s.json rejects NaN / Infinity / functions / undefined inside nested JSON
    expect(AOT.isNullishDateSymbolJson({ ...valid, metadata: { bad: Number.NaN } })).toBe(false);
    expect(AOT.isNullishDateSymbolJson({ ...valid, metadata: [() => 1] })).toBe(false);
    expect(AOT.isNullishDateSymbolJson({ ...valid, metadata: undefined })).toBe(false);
  });

  test("recursive toJsonSchema -> fromJsonSchema ($ref / $defs) full round-trip works in BOTH Ref & AOT", async () => {
    interface Category {
      readonly name: string;
      readonly children: readonly Category[];
    }
    const CategorySchema: Schema<Category> = s.recursive<Category>(
      (self) =>
        s.object(
          {
            name: s.nonEmpty(),
            children: s.array(self),
          },
          { extraKeys: "reject" },
        ),
      "Category",
    );

    const exportedJsonSchema = toJsonSchema(CategorySchema);
    expect(exportedJsonSchema.$ref).toBe("#/$defs/Category");
    expect(exportedJsonSchema.$defs).toBeDefined();

    // Round-trip back via fromJsonSchema with local $ref recursion support!
    const importedSchema = fromJsonSchema(exportedJsonSchema);
    const emitted = emitSchemaModule(importedSchema, {
      name: "ImportedCategory",
      runtimeImport: path.resolve("src/runtime/index.ts"),
      tsTypes: false,
    });
    expect(emitted.code).not.toContain("new Function");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-ref-rt-"));
    try {
      const outPath = path.join(tmpDir, "cat.mjs");
      await fsp.writeFile(outPath, emitted.code, "utf8");
      const mod = (await import(outPath)) as {
        isImportedCategory: (v: unknown) => boolean;
        decodeImportedCategory: (v: unknown) => { ok: boolean };
      };

      const tree: Category = {
        name: "root",
        children: [
          { name: "books", children: [{ name: "scifi", children: [] }] },
          { name: "games", children: [] },
        ],
      };
      const badTree = {
        name: "root",
        children: [{ name: "", children: [] }], // empty name violates minLength: 1
      };

      expect(refIs(importedSchema, tree)).toBe(true);
      expect(mod.isImportedCategory(tree)).toBe(true);
      expect(mod.decodeImportedCategory(tree).ok).toBe(true);

      expect(refIs(importedSchema, badTree)).toBe(false);
      expect(mod.isImportedCategory(badTree)).toBe(false);
      expect(mod.decodeImportedCategory(badTree).ok).toBe(false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("s.ifThenElse: conditional branching with exact field-level error paths, encode, stringify & JSON Schema round-trip", () => {
    const usOk = { country: "US" as const, state: "CA", zip: "94107" };
    const cnOk = { country: "CN", postalCode: "100000" };
    const usBad = { country: "US", state: "California", zip: "94107" };
    const cnBad = { country: "CN", postalCode: "" };

    for (const good of [usOk, cnOk]) {
      expect(refIs(AddressConditionalSchema, good)).toBe(true);
      expect(AOT.isAddressConditional(good)).toBe(true);
      const rDec = refDecode(AddressConditionalSchema, good);
      const aDec = AOT.decodeAddressConditional(good);
      expect(rDec.ok).toBe(true);
      expect(aDec.ok).toBe(true);
      if (rDec.ok && aDec.ok) {
        expect(aDec.value).toEqual(rDec.value);
        expect(AOT.encodeAddressConditional(aDec.value).ok).toBe(true);
        expect(AOT.stringifyAddressConditional(aDec.value)).toBe(JSON.stringify(good));
      }
    }

    // Exact nested field error path on `then` branch failure
    const rUsBad = refDecode(AddressConditionalSchema, usBad);
    const aUsBad = AOT.decodeAddressConditional(usBad);
    expect(rUsBad.ok).toBe(false);
    expect(aUsBad.ok).toBe(false);
    if (!rUsBad.ok && !aUsBad.ok) {
      expect(rUsBad.issues[0]?.path).toEqual(["state"]);
      expect(aUsBad.issues[0]?.path).toEqual(["state"]);
    }

    // Exact nested field error path on `else` branch failure
    const rCnBad = refDecode(AddressConditionalSchema, cnBad);
    const aCnBad = AOT.decodeAddressConditional(cnBad);
    expect(rCnBad.ok).toBe(false);
    expect(aCnBad.ok).toBe(false);
    if (!rCnBad.ok && !aCnBad.ok) {
      expect(rCnBad.issues[0]?.path).toEqual(["postalCode"]);
      expect(aCnBad.issues[0]?.path).toEqual(["postalCode"]);
    }

    // 2-arg if/then without else: non-matching passes through unchanged, matching validates `then`
    expect(refIs(AdminMfaConditionalSchema, { role: "user" })).toBe(true);
    expect(AOT.isAdminMfaConditional({ role: "user" })).toBe(true);
    expect(refIs(AdminMfaConditionalSchema, { role: "admin", mfaToken: "123456" })).toBe(true);
    expect(AOT.isAdminMfaConditional({ role: "admin", mfaToken: "123456" })).toBe(true);
    const refAdminFail = refDecode(AdminMfaConditionalSchema, { role: "admin", mfaToken: "12" });
    const adminFail = AOT.decodeAdminMfaConditional({ role: "admin", mfaToken: "12" });
    expect(refAdminFail.ok).toBe(false);
    expect(adminFail.ok).toBe(false);
    if (!refAdminFail.ok && !adminFail.ok) {
      expect(refAdminFail.issues[0]?.path).toEqual(["mfaToken"]);
      expect(adminFail.issues[0]?.path).toEqual(["mfaToken"]);
    }

    // JSON Schema emits native `if` / `then` / `else` and round-trips via fromJsonSchema
    const js = toJsonSchema(AddressConditionalSchema);
    expect(js.if).toBeDefined();
    expect(js.then).toBeDefined();
    expect(js.else).toBeDefined();
    const rt = fromJsonSchema(js);
    expect(refIs(rt, usOk)).toBe(true);
    expect(refIs(rt, cnOk)).toBe(true);
    expect(refIs(rt, usBad)).toBe(false);
    expect(refIs(rt, cnBad)).toBe(false);
  });

  test(".refine(..., { path }) anchors cross-field errors (even after codecs!) to exact nested paths in Ref & AOT", () => {
    const valid = {
      range: {
        start: "2026-06-01T00:00:00.000Z",
        end: "2026-06-02T00:00:00.000Z",
      },
    };
    const inverted = {
      range: {
        start: "2026-06-10T00:00:00.000Z",
        end: "2026-06-01T00:00:00.000Z",
      },
    };

    const rOk = refDecode(DateRangeAnchoredSchema, valid);
    const aOk = AOT.decodeDateRangeAnchored(valid);
    expect(rOk.ok).toBe(true);
    expect(aOk.ok).toBe(true);
    if (rOk.ok && aOk.ok) {
      // Static & runtime proof that InferOut preserves { range: { start: Date; end: Date } }
      expect(aOk.value.range.start.getTime()).toBe(Date.parse(valid.range.start));
      expect(aOk.value.range.end.getTime()).toBe(Date.parse(valid.range.end));
      expect(rOk.value.range.end.getTime()).toBe(aOk.value.range.end.getTime());
    }

    // Inverted date range fails with anchored path ["range", "end"] on BOTH Ref & AOT!
    const rBad = refDecode(DateRangeAnchoredSchema, inverted);
    const aBad = AOT.decodeDateRangeAnchored(inverted);
    expect(rBad.ok).toBe(false);
    expect(aBad.ok).toBe(false);
    if (!rBad.ok && !aBad.ok) {
      expect(rBad.issues[0]?.path).toEqual(["range", "end"]);
      expect(aBad.issues[0]?.path).toEqual(["range", "end"]);
      expect(aBad.issues[0]?.message).toBe("结束时间必须晚于开始时间");

      // Error formatters reflect the exact anchored path
      expect(summarizeIssues(aBad.issues, "zh-CN")).toBe("range.end 结束时间必须晚于开始时间");
      expect(flattenIssues(aBad.issues, "zh-CN").fieldErrors["range.end"]).toEqual([
        "结束时间必须晚于开始时间",
      ]);
      expect(
        treeifyIssues(aBad.issues, "zh-CN").properties?.range?.properties?.end?.errors,
      ).toEqual(["结束时间必须晚于开始时间"]);
    }

    // Encode also anchors path ["range", "end"] on domain failure
    const badDomain = {
      range: {
        start: new Date("2026-06-10T00:00:00.000Z"),
        end: new Date("2026-06-01T00:00:00.000Z"),
      },
    };
    const rEncBad = refEncode(DateRangeAnchoredSchema, badDomain);
    const aEncBad = AOT.encodeDateRangeAnchored(badDomain);
    expect(rEncBad.ok).toBe(false);
    expect(aEncBad.ok).toBe(false);
    if (!rEncBad.ok && !aEncBad.ok) {
      expect(rEncBad.issues[0]?.path).toEqual(["range", "end"]);
      expect(aEncBad.issues[0]?.path).toEqual(["range", "end"]);
    }
  });
});
