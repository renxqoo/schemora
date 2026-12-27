import { s, formatIssues, toJsonSchema, fromJsonSchema } from "../src/index.ts";
import { asyncSchema } from "../src/async/index.ts";
import { auditSchema, diffSchemas } from "../src/audit/index.ts";

// 1. Async validation pipeline (sync failure skips async checks)
const RegisterInput = s.object({ email: s.email(), username: s.nonEmpty() }).strict();
const reservedEmails = new Set(["admin@example.org"]);

const RegisterCheck = asyncSchema(RegisterInput).refine(
  async (data) => !reservedEmails.has(data.email),
  { path: ["email"], message: "Email is already registered" },
);

const res = await RegisterCheck.decode({ email: "admin@example.org", username: "root" });
if (!res.ok) {
  console.log("Async rejection:", formatIssues(res.issues));
}

// 2. JSON Schema export & import
const exported = toJsonSchema(RegisterInput, { target: "draft-2020-12" });
console.log("Exported JSON Schema:", JSON.stringify(exported));

const Imported = fromJsonSchema(exported, { validateFormats: true });
console.log(
  "Imported validator check:",
  Imported.is({ email: "alice@example.org", username: "alice" }),
);

// 3. Static audit & breaking-change diffing for CI
const audit = auditSchema(RegisterInput, { requireExplicitExtraKeys: true, rejectReDoS: true });
console.log("Audit summary:", audit.summary);

const RegisterV2 = s
  .object({
    email: s.email(),
    username: s.string({ min: 3 }), // Breaking: tightened min length
    tenantId: s.uuid(), // Breaking: new required field
  })
  .strict();

const diff = diffSchemas(RegisterInput, RegisterV2);
console.log("Compatible evolution:", diff.compatible);
console.log(
  "Breaking changes:",
  diff.breaking.map((c) => `${c.code} @ ${c.path}`),
);
