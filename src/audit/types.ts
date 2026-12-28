// Shared public types and path formatting helper for static schema audit and structural diff.

export type AuditSeverity = "error" | "warn" | "info";

export type AuditFindingCode =
  | "unsatisfiable"
  | "redos_risk"
  | "dead_union_branch"
  | "unguarded_recursion"
  | "implicit_strip"
  | "non_encodable"
  | "llm_missing_description"
  | "llm_unsupported_type";

export interface AuditFinding {
  readonly severity: AuditSeverity;
  readonly code: AuditFindingCode;
  readonly path: string;
  readonly message: string;
  readonly suggestion?: string;
}

export interface AuditOptions {
  /** Flag object schemas that rely on implicit default extraKeys ("strip") instead of explicitly choosing a mode. */
  readonly requireExplicitExtraKeys?: boolean;
  /** Audit compatibility with LLM Structured Outputs / Tool Calling (checks missing descriptions & non-JSON wire types). */
  readonly llm?: boolean;
  /** Report one-way transforms that disable bidirectional encode(). Defaults to true. */
  readonly checkEncodable?: boolean;
  /** Escalate ReDoS regex findings from "warn" to "error". Defaults to false. */
  readonly rejectReDoS?: boolean;
}

export interface AuditReport {
  readonly ok: boolean;
  readonly errors: readonly AuditFinding[];
  readonly warnings: readonly AuditFinding[];
  readonly infos: readonly AuditFinding[];
  readonly findings: readonly AuditFinding[];
  readonly summary: string;
}

export type ChangeSeverity = "breaking" | "safe" | "info";

export interface SchemaChange {
  readonly severity: ChangeSeverity;
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface SchemaDiff {
  readonly compatible: boolean;
  readonly breaking: readonly SchemaChange[];
  readonly safe: readonly SchemaChange[];
  readonly info: readonly SchemaChange[];
  readonly changes: readonly SchemaChange[];
  readonly summary: string;
}

export function joinPath(base: string, seg: string): string {
  return base.length === 0 ? seg : `${base}.${seg}`;
}
