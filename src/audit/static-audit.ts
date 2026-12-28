import { analyzeSchema, SchemaCompileError } from "../compiler/mid/analyze.ts";
import type { IRNode, ObjectNode } from "../ir/ast.ts";
import type { AnySchema } from "../ir/schema-types.ts";
import { joinPath, type AuditFinding, type AuditOptions, type AuditReport } from "./types.ts";

/**
 * Finds `meta.description` on `node` OR on any transparent inner wrapper
 * (so `.describe("...").default(...)` / `.describe("...").nullable()` / `.describe("...").trim()` all count).
 */
function findDescription(node: IRNode, depth = 0): string | undefined {
  if (depth > 16) return undefined;
  if (node.meta?.description !== undefined) return node.meta.description;
  switch (node.kind) {
    case "optional":
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
    case "transform":
      return findDescription(node.inner, depth + 1);
    case "codec":
      return findDescription(node.wire, depth + 1) ?? findDescription(node.domain, depth + 1);
    default:
      return undefined;
  }
}

function checkLlmUnsupportedType(node: IRNode, loc: string, findings: AuditFinding[]): void {
  if (
    node.kind === "bigint" ||
    node.kind === "symbol" ||
    node.kind === "map" ||
    node.kind === "set" ||
    node.kind === "blob" ||
    node.kind === "uint8array" ||
    node.kind === "instanceof" ||
    node.kind === "undefined"
  ) {
    const label = node.kind === "blob" ? (node.file ? "File" : "Blob") : node.kind;
    findings.push({
      severity: "warn",
      code: "llm_unsupported_type",
      path: loc,
      message: `Type '${label}' is not natively representable in LLM JSON Structured Outputs`,
      suggestion:
        node.kind === "bigint"
          ? "Use s.codec.bigintString() to serialize bigint over JSON"
          : "Wrap in a bidirectional JSON-compatible codec or use a JSON primitive",
    });
  } else if (node.kind === "date") {
    findings.push({
      severity: "warn",
      code: "llm_unsupported_type",
      path: loc,
      message: "Raw s.date() expects a JS Date instance instead of a JSON wire string",
      suggestion: "Use s.codec.isoDateTime() so LLMs output ISO-8601 strings and decode to Date",
    });
  }
}

interface AuditWalkState {
  readonly visitedLazy: WeakMap<IRNode, Set<string>>;
  readonly cleanCache: WeakMap<IRNode, Set<string>>;
}

function auditObjectNode(
  node: ObjectNode,
  path: string,
  loc: string,
  findings: AuditFinding[],
  opts: Required<AuditOptions>,
  state: AuditWalkState,
  hasOuterDescription: boolean,
): void {
  if (opts.requireExplicitExtraKeys && !node.explicitExtraKeys) {
    findings.push({
      severity: "warn",
      code: "implicit_strip",
      path: loc,
      message:
        "Object relies on implicit default extraKeys='strip' which silently drops unknown keys",
      suggestion:
        'Explicitly set { extraKeys: "reject" | "strip" | "passthrough" } or call .strict()',
    });
  }
  if (
    opts.llm &&
    path.length === 0 &&
    !hasOuterDescription &&
    findDescription(node) === undefined
  ) {
    findings.push({
      severity: "warn",
      code: "llm_missing_description",
      path: loc,
      message: "Root object schema is missing .describe(...) for LLM tool/output guidance",
      suggestion: 'Add .describe("...") to explain the schema purpose to the LLM',
    });
  }
  for (const prop of node.props) {
    const propPath = joinPath(path, prop.key);
    if (opts.llm && findDescription(prop.schema) === undefined) {
      findings.push({
        severity: "warn",
        code: "llm_missing_description",
        path: propPath,
        message: `Field '${propPath}' is missing .describe(...) for LLM guidance`,
        suggestion: `Add .describe("...") on '${prop.key}'`,
      });
    }
    walkAudit(prop.schema, propPath, findings, opts, state, false);
  }
}

function walkAudit(
  node: IRNode,
  path: string,
  findings: AuditFinding[],
  opts: Required<AuditOptions>,
  state: AuditWalkState,
  hasOuterDescription = false,
): void {
  if (!opts.llm && !opts.checkEncodable && !opts.requireExplicitExtraKeys) return;
  const cacheKey = `${opts.llm ? 1 : 0}${opts.checkEncodable ? 1 : 0}${opts.requireExplicitExtraKeys ? 1 : 0}${hasOuterDescription ? 1 : 0}${path.length === 0 ? 1 : 0}`;
  if (state.cleanCache.get(node)?.has(cacheKey)) return;
  const beforeCount = findings.length;
  walkAuditBody(node, path, findings, opts, state, hasOuterDescription);
  if (findings.length === beforeCount) {
    let seen = state.cleanCache.get(node);
    if (seen === undefined) {
      seen = new Set();
      state.cleanCache.set(node, seen);
    }
    seen.add(cacheKey);
  }
}

function walkAuditBody(
  node: IRNode,
  path: string,
  findings: AuditFinding[],
  opts: Required<AuditOptions>,
  state: AuditWalkState,
  hasOuterDescription: boolean,
): void {
  const loc = path.length > 0 ? path : "<root>";

  if (opts.llm) {
    checkLlmUnsupportedType(node, loc, findings);
  }

  const nextOuterDesc = hasOuterDescription || node.meta?.description !== undefined;

  switch (node.kind) {
    case "object":
      auditObjectNode(node, path, loc, findings, opts, state, hasOuterDescription);
      return;
    case "array":
      walkAudit(node.item, `${loc}[]`, findings, opts, state, false);
      return;
    case "tuple":
      for (let i = 0; i < node.items.length; i++) {
        walkAudit(node.items[i]!, `${loc}[${i}]`, findings, opts, state, false);
      }
      if (node.rest !== undefined) {
        walkAudit(node.rest, `${loc}[...rest]`, findings, opts, state, false);
      }
      return;
    case "record":
    case "map":
      walkAudit(node.key, `${loc}.<key>`, findings, opts, state, false);
      walkAudit(node.value, `${loc}.<value>`, findings, opts, state, false);
      return;
    case "set":
      walkAudit(node.item, `${loc}.<item>`, findings, opts, state, false);
      return;
    case "optional":
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
      walkAudit(node.inner, path, findings, opts, state, nextOuterDesc);
      return;
    case "transform":
      if (opts.checkEncodable) {
        findings.push({
          severity: "info",
          code: "non_encodable",
          path: loc,
          message: `One-way transform '${node.name}' disables bidirectional encode()`,
          suggestion: "Use s.codec(...) if you need lossless encode() round-trips",
        });
      }
      walkAudit(node.inner, path, findings, opts, state, nextOuterDesc);
      walkAudit(
        node.output,
        path,
        findings,
        opts.llm ? { ...opts, llm: false } : opts,
        state,
        false,
      );
      return;
    case "codec":
      // Only the wire is visible to the LLM; both sides still check encoding & explicit extraKeys.
      walkAudit(node.wire, path, findings, opts, state, nextOuterDesc);
      walkAudit(
        node.domain,
        path,
        findings,
        opts.llm ? { ...opts, llm: false } : opts,
        state,
        false,
      );
      return;
    case "union":
    case "xor":
      for (let i = 0; i < node.options.length; i++) {
        walkAudit(node.options[i]!, `${loc}|${i}`, findings, opts, state, false);
      }
      return;
    case "conditional":
      walkAudit(
        node.condition,
        `${loc}<if>`,
        findings,
        { ...opts, checkEncodable: false },
        state,
        false,
      );
      if (node.thenBranch !== undefined) {
        walkAudit(node.thenBranch, `${loc}<then>`, findings, opts, state, false);
      }
      if (node.elseBranch !== undefined) {
        walkAudit(node.elseBranch, `${loc}<else>`, findings, opts, state, false);
      }
      return;
    case "intersection":
      walkAudit(node.left, `${loc}&L`, findings, opts, state, false);
      walkAudit(node.right, `${loc}&R`, findings, opts, state, false);
      return;
    case "lazy": {
      // A lazy target can be reached as both a predicate and an encoded value,
      // and distinct recursive schemas may share the same explicit `id`.
      const target = node.getter().__ir;
      const modeKey = `${opts.llm}:${opts.checkEncodable}:${opts.requireExplicitExtraKeys}`;
      let seenModes = state.visitedLazy.get(target);
      if (seenModes?.has(modeKey)) return;
      if (seenModes === undefined) {
        seenModes = new Set();
        state.visitedLazy.set(target, seenModes);
      }
      seenModes.add(modeKey);
      walkAudit(target, path, findings, opts, state, nextOuterDesc);
      return;
    }
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "blob":
    case "uint8array":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "never":
    case "literal":
    case "enum":
    case "instanceof":
    case "custom":
      return;
    default: {
      const _: never = node;
      void _;
      return;
    }
  }
}

function collectAnalysisFindings(
  schema: AnySchema,
  opts: Required<AuditOptions>,
  findings: AuditFinding[],
): boolean {
  let checkEncodable = opts.checkEncodable;
  try {
    const analyzed = analyzeSchema(schema, { rejectReDoS: false });
    checkEncodable &&= !analyzed.isEncodable;
    for (const w of analyzed.warnings) {
      const loc = w.path.length > 0 ? w.path : "<root>";
      if (w.code === "potential_redos") {
        findings.push({
          severity: opts.rejectReDoS ? "error" : "warn",
          code: "redos_risk",
          path: loc,
          message: w.message,
          suggestion: "Rewrite the RegExp without nested quantifiers or overlapping alternations",
        });
      } else if (w.code === "dead_union_branch") {
        findings.push({
          severity: "warn",
          code: "dead_union_branch",
          path: loc,
          message: w.message,
          suggestion: "Remove the shadowed union branch or place narrower branches earlier",
        });
      }
    }
  } catch (err) {
    if (err instanceof SchemaCompileError) {
      findings.push({
        severity: "error",
        code: err.code,
        path: err.path.length > 0 ? err.path : "<root>",
        message: err.message,
        suggestion:
          err.code === "unguarded_recursion"
            ? "Ensure recursive schemas have a terminating base branch (e.g. .nullable(), .optional(), .array(), or s.union())"
            : "Fix contradictory or invalid constraints so valid inputs exist",
      });
    } else {
      throw err;
    }
  }
  return checkEncodable;
}

export function auditSchema(schema: AnySchema, options: AuditOptions = {}): AuditReport {
  const opts: Required<AuditOptions> = {
    requireExplicitExtraKeys: options.requireExplicitExtraKeys ?? false,
    llm: options.llm ?? false,
    checkEncodable: options.checkEncodable ?? true,
    rejectReDoS: options.rejectReDoS ?? false,
  };

  const findings: AuditFinding[] = [];
  const checkEncodable = collectAnalysisFindings(schema, opts, findings);
  const state: AuditWalkState = {
    visitedLazy: new WeakMap(),
    cleanCache: new WeakMap(),
  };
  walkAudit(schema.__ir, "", findings, { ...opts, checkEncodable }, state, false);

  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warn");
  const infos = findings.filter((f) => f.severity === "info");

  const summary =
    findings.length === 0
      ? "PASS: 0 errors, 0 warnings"
      : `${errors.length === 0 ? "WARN" : "FAIL"}: ${errors.length} error(s), ${warnings.length} warning(s), ${infos.length} info(s)\n` +
        findings
          .map((f) => `[${f.severity.toUpperCase()}] ${f.path} (${f.code}): ${f.message}`)
          .join("\n");

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    infos,
    findings,
    summary,
  };
}
