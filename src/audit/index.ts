// Public barrel for `schemora/audit` — static schema audit and wire-compatibility structural diff.
export { diffSchemas } from "./diff.ts";
export { auditSchema } from "./static-audit.ts";
export type {
  AuditFinding,
  AuditFindingCode,
  AuditOptions,
  AuditReport,
  AuditSeverity,
  ChangeSeverity,
  SchemaChange,
  SchemaDiff,
} from "./types.ts";
