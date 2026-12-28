import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import {
  flattenIssues,
  s,
  summarizeIssues,
  toJsonSchema,
  ValidationError,
} from "../../src/index.ts";
import * as AOT from "../fixtures/ai-first.gen.ts";
import {
  AddressWhenSchema,
  CategoryRecursiveSchema,
  type CategoryTree,
  CreateOrderV2Schema,
  UpdateOrderV2Schema,
  WebhookPayloadSchema,
} from "../fixtures/ai-first.schema.ts";

describe("AI-First & Human-Reviewable DX Architecture (Unified API, Audit, Diff, Streaming & AOT)", () => {
  test("unified single-entity Schema: fluent suffix chains + direct execution match compiled AOT 100%", () => {
    const validWire = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      email: "alice@example.com",
      note: "  expedited shipping  ",
      quantity: 3,
      role: "member" as const,
      createdAt: "2026-06-01T12:00:00.000Z",
      page: "4",
      range: {
        start: "2026-06-01T00:00:00.000Z",
        end: "2026-06-02T00:00:00.000Z",
      },
    };

    // Direct execution on the schema itself (no separate s.compile wrapper needed)
    const directRes = CreateOrderV2Schema.decode(validWire);
    const aotRes = AOT.decodeCreateOrderV2(validWire);
    expect(directRes.ok).toBe(true);
    expect(aotRes.ok).toBe(true);
    if (directRes.ok && aotRes.ok) {
      expect(directRes.value).toEqual(aotRes.value);
      expect(directRes.value.note).toBe("expedited shipping");
      expect(directRes.value.page).toBe(4);
      expect(directRes.value.createdAt).toBeInstanceOf(Date);
      expect(directRes.value.range.end.getTime()).toBeGreaterThan(
        directRes.value.range.start.getTime(),
      );

      // parse() returns domain object directly
      const parsed = CreateOrderV2Schema.parse(validWire);
      expect(parsed).toEqual(directRes.value);

      // Direct Standard Schema v1 support on the schema itself
      const stdRes = CreateOrderV2Schema["~standard"].validate(validWire);
      expect("value" in stdRes && stdRes.issues === undefined).toBe(true);

      // Direct stringify matches AOT stringify
      expect(CreateOrderV2Schema.stringify(directRes.value)).toBe(
        AOT.stringifyCreateOrderV2(aotRes.value),
      );
    }

    // Derived fluent object combinators (.omit().partial().extend().strict())
    const patch = { quantity: 10, reason: "VIP adjustment" };
    const directPatch = UpdateOrderV2Schema.decode(patch);
    const aotPatch = AOT.decodeUpdateOrderV2(patch);
    expect(directPatch.ok).toBe(true);
    expect(aotPatch.ok).toBe(true);
    if (directPatch.ok && aotPatch.ok) {
      expect(directPatch.value).toEqual(aotPatch.value);
    }
    expect(UpdateOrderV2Schema.decode({ reason: "ok", extraHack: 1 }).ok).toBe(false);
    expect(AOT.decodeUpdateOrderV2({ reason: "ok", extraHack: 1 }).ok).toBe(false);
  });

  test("inline field-level message & anchored cross-field refine produce identical messages in Ref & AOT", () => {
    const invalid = {
      id: "not-a-uuid",
      email: "bad-email",
      quantity: 0,
      role: "superadmin",
      createdAt: "2026-06-01T12:00:00.000Z",
      range: {
        start: "2026-06-10T00:00:00.000Z",
        end: "2026-06-01T00:00:00.000Z",
      },
    };

    const refRes = CreateOrderV2Schema.decode(invalid);
    const aotRes = AOT.decodeCreateOrderV2(invalid);
    expect(refRes.ok).toBe(false);
    expect(aotRes.ok).toBe(false);
    if (!refRes.ok && !aotRes.ok) {
      expect(aotRes.issues.map((i) => [i.path, i.message])).toEqual(
        refRes.issues.map((i) => [i.path, i.message]),
      );

      const flat = flattenIssues(aotRes.issues);
      expect(flat.fieldErrors.id).toEqual(["订单 ID 必须为合法 UUID"]);
      expect(flat.fieldErrors.email).toEqual(["请输入合法邮箱地址"]);
      expect(flat.fieldErrors.quantity).toEqual(["购买数量必须在 1 到 9999 之间"]);
      expect(flat.fieldErrors.role).toEqual(["角色只能为 admin/member/guest"]);
      expect(flat.fieldErrors["range.end"]).toEqual(["结束时间必须晚于开始时间"]);
    }

    // parse() throws ValidationError with custom message
    expect(() => CreateOrderV2Schema.parse(invalid)).toThrow(ValidationError);
  });

  test("s.when, s.recursive, s.coerce.* and s.codec.* match Ref === AOT", () => {
    // s.when: auto-passthrough condition object & exact branch error messages
    const usOk = { country: "US" as const, state: "NY", zip: "10001" };
    const cnOk = { country: "CN", postalCode: "200000" };
    const usBad = { country: "US", state: "NewYork", zip: "abc" };

    expect(AddressWhenSchema.is(usOk)).toBe(true);
    expect(AOT.isAddressWhen(usOk)).toBe(true);
    expect(AddressWhenSchema.is(cnOk)).toBe(true);
    expect(AOT.isAddressWhen(cnOk)).toBe(true);

    const rUsBad = AddressWhenSchema.decode(usBad);
    const aUsBad = AOT.decodeAddressWhen(usBad);
    expect(rUsBad.ok).toBe(false);
    expect(aUsBad.ok).toBe(false);
    if (!rUsBad.ok && !aUsBad.ok) {
      expect(aUsBad.issues).toEqual(rUsBad.issues);
      expect(summarizeIssues(aUsBad.issues)).toContain("state 美国州代码需为 2 位");
      expect(summarizeIssues(aUsBad.issues)).toContain("zip 美国邮编需为 5 位数字");
    }

    // s.recursive: zero-boilerplate self-referencing schema
    const tree: CategoryTree = {
      name: "Root",
      children: [
        { name: "Books", children: [{ name: "SciFi", children: [] }] },
        { name: "Music", children: [] },
      ],
    };
    expect(CategoryRecursiveSchema.is(tree)).toBe(true);
    expect(AOT.isCategoryRecursive(tree)).toBe(true);
    expect(CategoryRecursiveSchema.stringify(tree)).toBe(AOT.stringifyCategoryRecursive(tree));
    const badTree = { name: "Root", children: [{ name: "", children: [] }] };
    const rTreeBad = CategoryRecursiveSchema.decode(badTree);
    const aTreeBad = AOT.decodeCategoryRecursive(badTree);
    expect(rTreeBad.ok).toBe(false);
    expect(aTreeBad.ok).toBe(false);
    if (!rTreeBad.ok && !aTreeBad.ok) {
      expect(aTreeBad.issues[0]?.path).toEqual(["children", 0, "name"]);
      expect(aTreeBad.issues[0]?.message).toBe("分类名不能为空");
    }

    // s.coerce.boolean + s.codec.isoDate + s.codec.intString + s.codec.jsonString
    const hookWire = {
      eventId: "550e8400-e29b-41d4-a716-446655440000",
      enabled: "false",
      publishDate: "2026-06-15",
      retryCount: "3",
      dataJson: '{"action":"created","targetId":"ord_42"}',
    };
    const rHook = WebhookPayloadSchema.decode(hookWire);
    const aHook = AOT.decodeWebhookPayload(hookWire);
    expect(rHook.ok).toBe(true);
    expect(aHook.ok).toBe(true);
    if (rHook.ok && aHook.ok) {
      expect(aHook.value).toEqual(rHook.value);
      expect(aHook.value.enabled).toBe(false);
      expect(aHook.value.publishDate.toISOString()).toBe("2026-06-15T00:00:00.000Z");
      expect(aHook.value.retryCount).toBe(3);
      expect(aHook.value.dataJson).toEqual({ action: "created", targetId: "ord_42" });

      // Bidirectional encode round-trip
      const rEnc = WebhookPayloadSchema.encode(rHook.value);
      const aEnc = AOT.encodeWebhookPayload(aHook.value);
      expect(rEnc.ok).toBe(true);
      expect(aEnc.ok).toBe(true);
      if (rEnc.ok && aEnc.ok) {
        expect(aEnc.value.publishDate).toBe("2026-06-15");
        expect(aEnc.value.retryCount).toBe("3");
        expect(JSON.parse(aEnc.value.dataJson)).toEqual({
          action: "created",
          targetId: "ord_42",
        });
      }
    }

    // Safe coercion rejects JS/Zod traps
    expect(AOT.decodeWebhookPayload({ ...hookWire, enabled: "" }).ok).toBe(false);
    expect(AOT.decodeWebhookPayload({ ...hookWire, retryCount: "11" }).ok).toBe(false);
    expect(AOT.decodeWebhookPayload({ ...hookWire, dataJson: '{"action":"deleted"}' }).ok).toBe(
      false,
    );
  });

  test("first-class IR metadata (.describe / .meta) emits into Draft 2020-12 & llm-strict JSON Schema", () => {
    const standardJs = toJsonSchema(CreateOrderV2Schema);
    expect(standardJs.title).toBe("CreateOrderRequest");
    expect(standardJs.description).toBe("创建订单请求载荷");
    expect(standardJs.examples).toEqual([{ id: "550e8400-e29b-41d4-a716-446655440000" }]);

    const props = standardJs.properties as Record<string, Record<string, unknown>>;
    expect(props.id?.description).toBe("订单唯一标识");
    expect(props.email?.description).toBe("客户邮箱");
    // Preserved even when .describe() was called AFTER .optional()!
    expect(props.note?.description).toBe("订单备注");

    // llm-strict mode: additionalProperties=false, all keys required, optional fields nullable
    const llmJs = toJsonSchema(CreateOrderV2Schema, { target: "llm-strict" });
    expect(llmJs.additionalProperties).toBe(false);
    const llmReq = llmJs.required as string[];
    expect(llmReq).toContain("note");
    const llmProps = llmJs.properties as Record<string, Record<string, unknown>>;
    expect(llmProps.note?.anyOf).toBeDefined();
  });

  test("auditSchema() statically catches AI mistakes for human PR review", () => {
    // 1. Unsatisfiable bounds
    const badRange = s.object({ count: s.int({ min: 10, max: 5 }) });
    const r1 = auditSchema(badRange);
    expect(r1.ok).toBe(false);
    expect(r1.errors.some((e) => e.code === "unsatisfiable")).toBe(true);

    // 2. ReDoS regex
    const redosSchema = s.object({ code: s.string({ pattern: /(a+)+$/ }) });
    const r2Warn = auditSchema(redosSchema);
    expect(r2Warn.ok).toBe(true);
    expect(r2Warn.warnings.some((w) => w.code === "redos_risk")).toBe(true);
    const r2Strict = auditSchema(redosSchema, { rejectReDoS: true });
    expect(r2Strict.ok).toBe(false);
    expect(r2Strict.errors.some((e) => e.code === "redos_risk")).toBe(true);

    // 3. Dead union branch
    const deadUnion = s.union([s.string(), s.literal("never-reached")]);
    expect(auditSchema(deadUnion).warnings.some((w) => w.code === "dead_union_branch")).toBe(true);

    // 4. Unguarded infinite recursion
    const badRec = s.recursive<unknown>((self) => s.object({ next: self }), "InfLoop");
    const r4 = auditSchema(badRec);
    expect(r4.ok).toBe(false);
    expect(r4.errors.some((e) => e.code === "unguarded_recursion")).toBe(true);

    // 5. Implicit strip vs explicit strict
    const implicitObj = s.object({ a: s.string() });
    expect(
      auditSchema(implicitObj, { requireExplicitExtraKeys: true }).warnings.some(
        (w) => w.code === "implicit_strip",
      ),
    ).toBe(true);
    expect(
      auditSchema(implicitObj.strict(), { requireExplicitExtraKeys: true }).warnings.length,
    ).toBe(0);

    // 6. LLM audit: flags missing description & raw bigint/date, accepts wire codecs with descriptions
    const badLlm = s.object({ createdAt: s.date(), total: s.bigint() });
    const llmReport = auditSchema(badLlm, { llm: true });
    expect(llmReport.warnings.some((w) => w.code === "llm_missing_description")).toBe(true);
    expect(llmReport.warnings.filter((w) => w.code === "llm_unsupported_type").length).toBe(2);

    const goodLlm = s
      .object({
        createdAt: s.codec.isoDateTime().describe("Creation time in ISO-8601"),
        total: s.codec.bigintString().describe("Total amount as integer string"),
      })
      .strict()
      .describe("Invoice payload");
    const goodLlmReport = auditSchema(goodLlm, { llm: true, requireExplicitExtraKeys: true });
    expect(goodLlmReport.ok).toBe(true);
    expect(goodLlmReport.warnings.length).toBe(0);
    expect(goodLlmReport.summary).toContain("PASS");
  });

  test("diffSchemas() detects BREAKING vs SAFE schema changes directly from pure IR", () => {
    const v1 = s
      .object({
        id: s.uuid(),
        name: s.string({ min: 1, max: 50 }).describe("User name"),
        age: s.int({ min: 0, max: 120 }).optional(),
        role: s.enum(["admin", "member", "guest"]),
      })
      .strict();

    // Backward-compatible evolution (v1 -> v2Safe)
    const v2Safe = s
      .object({
        id: s.uuid(),
        name: s.string({ min: 1, max: 100 }).describe("Full display name"),
        age: s.int({ min: 0, max: 150 }).nullable().optional(),
        role: s.enum(["admin", "member", "guest", "auditor"]),
        nickname: s.string().optional(),
      })
      .strip();

    const safeDiff = diffSchemas(v1, v2Safe);
    expect(safeDiff.compatible).toBe(true);
    expect(safeDiff.breaking.length).toBe(0);
    expect(safeDiff.safe.some((c) => c.code === "added_optional_field")).toBe(true);
    expect(safeDiff.safe.some((c) => c.code === "added_enum_value")).toBe(true);
    expect(safeDiff.safe.some((c) => c.code === "relaxed_max")).toBe(true);
    expect(safeDiff.info.some((c) => c.code === "meta_changed")).toBe(true);

    // Breaking evolution (v1 -> v2Break)
    const v2Break = s
      .object({
        id: s.int(), // type changed!
        name: s.string({ min: 3, max: 20 }), // min increased, max decreased!
        age: s.int({ min: 0, max: 120 }), // optional -> required!
        role: s.enum(["admin", "member"]), // removed 'guest'!
        tenantId: s.uuid(), // added required field!
      })
      .strict();

    const breakDiff = diffSchemas(v1, v2Break);
    expect(breakDiff.compatible).toBe(false);
    const codes = new Set(breakDiff.breaking.map((b) => b.code));
    expect(codes.has("type_changed")).toBe(true);
    expect(codes.has("tightened_min")).toBe(true);
    expect(codes.has("tightened_max")).toBe(true);
    expect(codes.has("optional_to_required")).toBe(true);
    expect(codes.has("removed_enum_value")).toBe(true);
    expect(codes.has("added_required_field")).toBe(true);
    expect(breakDiff.summary).toContain("BREAKING");

    // Cycle-safe recursive diff
    const recDiff = diffSchemas(CategoryRecursiveSchema, CategoryRecursiveSchema);
    expect(recDiff.compatible).toBe(true);
    expect(recDiff.changes.length).toBe(0);
  });

  test("auditSchema() honors root .describe(...) placed on transparent outer wrappers", () => {
    const base = s.object({ a: s.string().describe("Field a") }).strict();
    const wrappedVariants = [
      base.refine(() => true).describe("root"),
      base.readonly().describe("root"),
      base.brand("X").describe("root"),
      base
        .refine(() => true)
        .readonly()
        .describe("root"),
      base.nullable().describe("root"),
    ];
    for (const schema of wrappedVariants) {
      const report = auditSchema(schema, { llm: true, requireExplicitExtraKeys: true });
      expect(report.warnings.filter((w) => w.code === "llm_missing_description")).toEqual([]);
    }

    const undescribed = base.refine(() => true);
    const missingReport = auditSchema(undescribed, { llm: true });
    expect(
      missingReport.warnings.some(
        (w) => w.code === "llm_missing_description" && w.path === "<root>",
      ),
    ).toBe(true);
  });

  test("auditSchema() preserves requireExplicitExtraKeys on codec.domain when llm is enabled", () => {
    const customCodec = s.codec({
      name: "jsonPair",
      wire: s.string().describe("Encoded pair"),
      domain: s.object({ x: s.int(), y: s.int() }),
      decode: (raw) => JSON.parse(raw) as { x: number; y: number },
      encode: (val) => JSON.stringify(val),
    });
    const root = s
      .object({ pair: customCodec.describe("Pair field") })
      .strict()
      .describe("Root");

    const withoutLlm = auditSchema(root, { requireExplicitExtraKeys: true });
    const withLlm = auditSchema(root, { llm: true, requireExplicitExtraKeys: true });

    expect(
      withoutLlm.warnings.filter((w) => w.code === "implicit_strip").map((w) => w.path),
    ).toEqual(["pair"]);
    expect(withLlm.warnings.filter((w) => w.code === "implicit_strip").map((w) => w.path)).toEqual([
      "pair",
    ]);
    expect(withLlm.warnings.filter((w) => w.code === "llm_missing_description")).toEqual([]);
  });

  test("diffSchemas() reports meta_changed for description and deprecated changes on .readonly() wrappers", () => {
    const descDiff = diffSchemas(
      s.string().readonly().describe("old"),
      s.string().readonly().describe("new"),
    );
    expect(descDiff.compatible).toBe(true);
    expect(descDiff.info.some((c) => c.code === "meta_changed" && c.path === "<root>")).toBe(true);

    const depAdded = diffSchemas(
      s.string().readonly(),
      s.string().readonly().meta({ deprecated: true }),
    );
    expect(depAdded.compatible).toBe(true);
    expect(
      depAdded.info.some((c) => c.code === "meta_changed" && c.message === "Marked as deprecated"),
    ).toBe(true);

    const depRemoved = diffSchemas(
      s.string().readonly().meta({ deprecated: true }),
      s.string().readonly(),
    );
    expect(depRemoved.compatible).toBe(true);
    expect(
      depRemoved.info.some(
        (c) => c.code === "meta_changed" && c.message === "Removed deprecated flag",
      ),
    ).toBe(true);

    const innerVsOuterSame = diffSchemas(
      s.string().describe("same"),
      s.string().readonly().describe("same"),
    );
    expect(innerVsOuterSame.info.filter((c) => c.code === "meta_changed")).toEqual([]);

    const nestedChain = diffSchemas(
      s.string().meta({ deprecated: true }).readonly().describe("v1"),
      s.string().readonly().describe("v1"),
    );
    expect(
      nestedChain.info.some(
        (c) => c.code === "meta_changed" && c.message === "Removed deprecated flag",
      ),
    ).toBe(true);
  });

  test("in-file zero-split AOT transform compiles fluent schemas with .parse, inline message & llm-strict JSON Schema", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-aifirst-"));
    try {
      const entry = path.join(tmpDir, "handler.ts");
      const outFile = path.join(tmpDir, "handler.aot.ts");
      const src = `
import { s, toJsonSchema } from ${JSON.stringify(path.resolve("src/index.ts"))};

const ToolArgsSchema = s.object({
  query: s.nonEmpty({ message: "搜索词不能为空" }).describe("Search query"),
  limit: s.int({ min: 1, max: 50 }).default(10).describe("Max results"),
}).strict().describe("Search tool input");

export const ToolArgs = s.compile(ToolArgsSchema);
export const schemaJson = toJsonSchema(ToolArgsSchema, { target: "llm-strict" });
`;
      await fs.writeFile(entry, src, "utf8");
      const transformed = await transformInFileCompile(src, entry, {
        runtimeImport: path.resolve("src/runtime/index.ts"),
        coreImport: path.resolve("src/index.ts"),
      });
      expect(transformed).not.toBeNull();
      expect(transformed!.compiledCount).toBe(1);
      expect(transformed!.code).not.toContain("new Function");
      expect(transformed!.code).not.toContain("eval(");

      await fs.writeFile(outFile, transformed!.code, "utf8");
      const mod = (await import(outFile)) as {
        ToolArgs: {
          is: (v: unknown) => boolean;
          decode: (v: unknown) => { ok: boolean; value?: unknown; issues?: { message?: string }[] };
          parse: (v: unknown) => { query: string; limit: number };
        };
        schemaJson: Record<string, unknown>;
      };

      expect(mod.ToolArgs.parse({ query: "bun aot" })).toEqual({ query: "bun aot", limit: 10 });
      const fail = mod.ToolArgs.decode({ query: "" });
      expect(fail.ok).toBe(false);
      expect(fail.issues?.[0]?.message).toBe("搜索词不能为空");
      expect(mod.schemaJson.description).toBe("Search tool input");
      expect(mod.schemaJson.additionalProperties).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
