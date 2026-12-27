import { classifyRootTags } from "../compiler/mid/decision-tree.ts";
import {
  canAcceptUndefined,
  findDiscriminator,
  hasPropertyDefault,
  isNodePureIdentity,
  objectBranch,
} from "../ir/walk.ts";
import { patternKey } from "../ir/template.ts";
import { analyzeSchema, SchemaCompileError } from "../compiler/mid/analyze.ts";
import type { AnySchema, ExtraKeysMode, IRNode, ObjectNode } from "../ir/nodes.ts";

// ============================================================================
// Static Schema Audit (Designed for Human Review of AI-Generated Schemas)
// ============================================================================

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

function joinPath(base: string, seg: string): string {
  return base.length === 0 ? seg : `${base}.${seg}`;
}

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

function walkAudit(
  node: IRNode,
  path: string,
  findings: AuditFinding[],
  opts: Required<AuditOptions>,
  visitedLazy: Set<string>,
): void {
  if (!opts.llm && !opts.checkEncodable && !opts.requireExplicitExtraKeys) return;
  const loc = path.length > 0 ? path : "<root>";

  if (opts.llm) {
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

  switch (node.kind) {
    case "object": {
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
      if (opts.llm && path.length === 0 && findDescription(node) === undefined) {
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
        walkAudit(prop.schema, propPath, findings, opts, visitedLazy);
      }
      return;
    }
    case "array":
      walkAudit(node.item, `${loc}[]`, findings, opts, visitedLazy);
      return;
    case "tuple":
      for (let i = 0; i < node.items.length; i++) {
        walkAudit(node.items[i]!, `${loc}[${i}]`, findings, opts, visitedLazy);
      }
      if (node.rest !== undefined) {
        walkAudit(node.rest, `${loc}[...rest]`, findings, opts, visitedLazy);
      }
      return;
    case "record":
      walkAudit(node.key, `${loc}.<key>`, findings, opts, visitedLazy);
      walkAudit(node.value, `${loc}.<value>`, findings, opts, visitedLazy);
      return;
    case "map":
      walkAudit(node.key, `${loc}.<key>`, findings, opts, visitedLazy);
      walkAudit(node.value, `${loc}.<value>`, findings, opts, visitedLazy);
      return;
    case "set":
      walkAudit(node.item, `${loc}.<item>`, findings, opts, visitedLazy);
      return;
    case "optional":
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
      walkAudit(node.inner, path, findings, opts, visitedLazy);
      return;
    case "transform":
      if (opts.checkEncodable)
        findings.push({
          severity: "info",
          code: "non_encodable",
          path: loc,
          message: `One-way transform '${node.name}' disables bidirectional encode()`,
          suggestion: "Use s.codec(...) if you need lossless encode() round-trips",
        });
      walkAudit(node.inner, path, findings, opts, visitedLazy);
      if (!opts.llm) walkAudit(node.output, path, findings, opts, visitedLazy);
      return;
    case "codec":
      // Only the wire is visible to the LLM. Both sides must support encoding.
      walkAudit(node.wire, path, findings, opts, visitedLazy);
      walkAudit(
        node.domain,
        path,
        findings,
        opts.llm ? { ...opts, llm: false, requireExplicitExtraKeys: false } : opts,
        visitedLazy,
      );
      return;
    case "union":
    case "xor":
      for (let i = 0; i < node.options.length; i++) {
        walkAudit(node.options[i]!, `${loc}|${i}`, findings, opts, visitedLazy);
      }
      return;
    case "conditional":
      walkAudit(
        node.condition,
        `${loc}<if>`,
        findings,
        { ...opts, checkEncodable: false },
        visitedLazy,
      );
      if (node.thenBranch !== undefined) {
        walkAudit(node.thenBranch, `${loc}<then>`, findings, opts, visitedLazy);
      }
      if (node.elseBranch !== undefined) {
        walkAudit(node.elseBranch, `${loc}<else>`, findings, opts, visitedLazy);
      }
      return;
    case "intersection":
      walkAudit(node.left, `${loc}&L`, findings, opts, visitedLazy);
      walkAudit(node.right, `${loc}&R`, findings, opts, visitedLazy);
      return;
    case "lazy": {
      // A lazy target can be reached as both a predicate and an encoded value.
      const key = `${opts.llm}:${opts.checkEncodable}:${opts.requireExplicitExtraKeys}:${node.id}`;
      if (visitedLazy.has(key)) return;
      visitedLazy.add(key);
      walkAudit(node.getter().__ir, path, findings, opts, visitedLazy);
      return;
    }
    default:
      return;
  }
}

export function auditSchema(schema: AnySchema, options: AuditOptions = {}): AuditReport {
  const opts: Required<AuditOptions> = {
    requireExplicitExtraKeys: options.requireExplicitExtraKeys ?? false,
    llm: options.llm ?? false,
    checkEncodable: options.checkEncodable ?? true,
    rejectReDoS: options.rejectReDoS ?? false,
  };

  const findings: AuditFinding[] = [];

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

  walkAudit(schema.__ir, "", findings, { ...opts, checkEncodable }, new Set());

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

// ============================================================================
// Structural comparison of accepted wire inputs
// ============================================================================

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

const EXTRA_KEYS_RANK: Record<ExtraKeysMode, number> = {
  reject: 0,
  strip: 1,
  passthrough: 2,
};

function unwrapReadonly(node: IRNode): IRNode {
  return node.kind === "readonly" ? unwrapReadonly(node.inner) : node;
}

function compareMinBound(
  before: number | bigint | undefined,
  after: number | bigint | undefined,
  path: string,
  label: string,
  out: SchemaChange[],
): void {
  if (before === after) return;
  if (after === undefined && before !== undefined) {
    out.push({
      severity: "safe",
      path,
      code: "relaxed_min",
      message: `Removed ${label} constraint (was ${String(before)})`,
    });
  } else if (before === undefined && after !== undefined) {
    out.push({
      severity: "breaking",
      path,
      code: "tightened_min",
      message: `Added ${label} constraint (${String(after)})`,
    });
  } else if (before !== undefined && after !== undefined) {
    if (after > before) {
      out.push({
        severity: "breaking",
        path,
        code: "tightened_min",
        message: `Tightened ${label} from ${String(before)} to ${String(after)}`,
      });
    } else {
      out.push({
        severity: "safe",
        path,
        code: "relaxed_min",
        message: `Relaxed ${label} from ${String(before)} to ${String(after)}`,
      });
    }
  }
}

function compareMaxBound(
  before: number | bigint | undefined,
  after: number | bigint | undefined,
  path: string,
  label: string,
  out: SchemaChange[],
): void {
  if (before === after) return;
  if (after === undefined && before !== undefined) {
    out.push({
      severity: "safe",
      path,
      code: "relaxed_max",
      message: `Removed ${label} constraint (was ${String(before)})`,
    });
  } else if (before === undefined && after !== undefined) {
    out.push({
      severity: "breaking",
      path,
      code: "tightened_max",
      message: `Added ${label} constraint (${String(after)})`,
    });
  } else if (before !== undefined && after !== undefined) {
    if (after < before) {
      out.push({
        severity: "breaking",
        path,
        code: "tightened_max",
        message: `Tightened ${label} from ${String(before)} to ${String(after)}`,
      });
    } else {
      out.push({
        severity: "safe",
        path,
        code: "relaxed_max",
        message: `Relaxed ${label} from ${String(before)} to ${String(after)}`,
      });
    }
  }
}

interface EffectiveBound {
  readonly value: number;
  readonly exclusive: boolean;
}

function effectiveLower(min?: number, exMin?: number): EffectiveBound | undefined {
  if (min === undefined && exMin === undefined) return undefined;
  if (min !== undefined && exMin === undefined) return { value: min, exclusive: false };
  if (min === undefined && exMin !== undefined) return { value: exMin, exclusive: true };
  if (exMin! >= min!) return { value: exMin!, exclusive: true };
  return { value: min!, exclusive: false };
}

function effectiveUpper(max?: number, exMax?: number): EffectiveBound | undefined {
  if (max === undefined && exMax === undefined) return undefined;
  if (max !== undefined && exMax === undefined) return { value: max, exclusive: false };
  if (max === undefined && exMax !== undefined) return { value: exMax, exclusive: true };
  if (exMax! <= max!) return { value: exMax!, exclusive: true };
  return { value: max!, exclusive: false };
}

function compareNumberLower(
  b: EffectiveBound | undefined,
  a: EffectiveBound | undefined,
  loc: string,
  out: SchemaChange[],
): void {
  if (b === undefined && a === undefined) return;
  if (b !== undefined && a === undefined) {
    out.push({ severity: "safe", path: loc, code: "relaxed_min", message: `Removed lower bound` });
    return;
  }
  if (b === undefined && a !== undefined) {
    out.push({
      severity: "breaking",
      path: loc,
      code: "tightened_min",
      message: `Added lower bound (${a.exclusive ? ">" : ">="} ${a.value})`,
    });
    return;
  }
  if (b!.value === a!.value && b!.exclusive === a!.exclusive) return;
  const tightened = a!.value > b!.value || (a!.value === b!.value && a!.exclusive && !b!.exclusive);
  out.push({
    severity: tightened ? "breaking" : "safe",
    path: loc,
    code: tightened ? "tightened_min" : "relaxed_min",
    message: `${tightened ? "Tightened" : "Relaxed"} lower bound from ${b!.exclusive ? ">" : ">="} ${b!.value} to ${a!.exclusive ? ">" : ">="} ${a!.value}`,
  });
}

function compareNumberUpper(
  b: EffectiveBound | undefined,
  a: EffectiveBound | undefined,
  loc: string,
  out: SchemaChange[],
): void {
  if (b === undefined && a === undefined) return;
  if (b !== undefined && a === undefined) {
    out.push({ severity: "safe", path: loc, code: "relaxed_max", message: `Removed upper bound` });
    return;
  }
  if (b === undefined && a !== undefined) {
    out.push({
      severity: "breaking",
      path: loc,
      code: "tightened_max",
      message: `Added upper bound (${a.exclusive ? "<" : "<="} ${a.value})`,
    });
    return;
  }
  if (b!.value === a!.value && b!.exclusive === a!.exclusive) return;
  const tightened = a!.value < b!.value || (a!.value === b!.value && a!.exclusive && !b!.exclusive);
  out.push({
    severity: tightened ? "breaking" : "safe",
    path: loc,
    code: tightened ? "tightened_max" : "relaxed_max",
    message: `${tightened ? "Tightened" : "Relaxed"} upper bound from ${b!.exclusive ? "<" : "<="} ${b!.value} to ${a!.exclusive ? "<" : "<="} ${a!.value}`,
  });
}

// Candidate matching ignores field order. Always compare the matched pair
// recursively. Intern child keys to keep shared graphs compact.
function createBranchKey() {
  const seen = new Map<IRNode, number>();
  const shapes = new Map<string, number>();
  function key(node: IRNode): number {
    const cached = seen.get(node);
    if (cached !== undefined) return cached;
    const shape = describe(node);
    const id = shapes.get(shape) ?? shapes.size;
    shapes.set(shape, id);
    seen.set(node, id);
    return id;
  }
  function describe(node: IRNode): string {
    switch (node.kind) {
      case "literal":
        return `lit:${typeof node.value}:${String(node.value)}`;
      case "enum":
        return `enum:[${JSON.stringify(node.values.map((x) => [typeof x, String(x)]).sort())}]`;
      case "string":
        return `str:${node.format ?? ""}:${node.pattern ? patternKey(node.pattern) : ""}:${node.min ?? ""}:${node.max ?? ""}`;
      case "number":
        return `num:${node.int ? "i" : "f"}:${node.safeInt ? "s" : ""}:${node.finite ? "F" : ""}:${node.min ?? ""}:${node.max ?? ""}`;
      case "object": {
        const sortedProps = [...node.props].sort((x, y) =>
          x.key < y.key ? -1 : x.key > y.key ? 1 : 0,
        );
        const parts = sortedProps.map((p) => {
          return JSON.stringify([p.key, p.optional, key(p.schema)]);
        });
        return `obj:{${parts.join(",")}}`;
      }
      case "array":
        return `arr:[${key(node.item)}]`;
      case "tuple":
        return `tup:[${node.items.map((it) => key(it)).join(",")}|${node.rest ? key(node.rest) : ""}]`;
      case "record":
        return `rec${node.plainObject ? ":plain" : ""}:<${key(node.key)},${key(node.value)}>`;
      case "map":
        return `map:<${key(node.key)},${key(node.value)}>`;
      case "set":
        return `set:<${key(node.item)}>`;
      case "nullable":
      case "undefinable":
      case "optional":
      case "readonly":
      case "default":
      case "catch":
        return `${node.kind}(${key(node.inner)})`;
      case "codec":
        return `codec:${node.name}(${key(node.wire)}->${key(node.domain)})`;
      case "instanceof":
        return `inst:${node.name}`;
      case "blob":
        return `blob:${node.file ? "file" : "blob"}`;
      case "uint8array":
        return "uint8array";
      case "custom":
        return `custom:${node.name}`;
      case "lazy":
        return `lazy:${node.id}`;
      default:
        return node.kind;
    }
  }

  return key;
}

interface DiffContext {
  readonly branchKey: (node: IRNode) => number;
  readonly unchanged: Set<string>;
  readonly nodeIds: Map<IRNode, number>;
  readonly observe: "none" | "structure" | "value" | "uniqueRows";
  readonly routed: boolean;
  readonly activePairs: Set<string>;
}

function getNodeId(ctx: DiffContext, node: IRNode): number {
  let id = ctx.nodeIds.get(node);
  if (id === undefined) {
    id = ctx.nodeIds.size;
    ctx.nodeIds.set(node, id);
  }
  return id;
}

// Checks that admit additional inputs leave previous successes unchanged.
// Only operations that can change an old result need an observer. Callbacks
// can inspect key order, whereas deep equality and merging ignore it.
function observing(ctx: DiffContext, observe: "structure" | "value"): DiffContext {
  return ctx.observe === "value" || ctx.observe === observe ? ctx : { ...ctx, observe };
}

function projection(change: SchemaChange, observed: boolean): SchemaChange {
  if (!observed || change.severity !== "safe") return change;
  return {
    severity: "breaking",
    path: change.path,
    code: "projection_changed",
    message: `A parent constraint depends on the converted value. ${change.message}`,
  };
}

function changesMembership(change: SchemaChange): boolean {
  return change.code !== "field_order_changed" && change.code !== "union_priority_changed";
}

// A formerly failing child can now replace a fallback or a later winner.
// Even a change to acceptance alone can then alter an old decoded value.
function diffRouted(
  before: IRNode,
  after: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
) {
  if (ctx.observe === "none" || ctx.routed) return diffNodes(before, after, path, out, ctx);
  const start = out.length;
  diffNodes(before, after, path, out, { ...ctx, routed: true });
  for (let i = start; i < out.length; i++) {
    const change = out[i]!;
    if (changesMembership(change)) out[i] = projection(change, true);
  }
}

// Nested unions try alternatives in the same order as the flattened list.
// A repeated branch cannot win after its first attempt failed.
function alternatives(node: IRNode, paths?: string[]): IRNode[] {
  const seen = new Set<IRNode>();
  const options: IRNode[] = [];
  function visit(n: IRNode, suffix: string) {
    if (seen.has(n)) return;
    seen.add(n);
    if (n.kind === "union") {
      n.options.forEach((option, i) => visit(option, `${suffix}|${i}`));
    } else {
      paths?.push(suffix);
      options.push(n);
    }
  }
  visit(node, "");
  return options;
}

function overlap(left: IRNode, right: IRNode): boolean {
  const a = objectBranch(left),
    b = objectBranch(right);
  if (
    a &&
    b &&
    findDiscriminator([
      { node: a, branchIndex: 0 },
      { node: b, branchIndex: 1 },
    ])
  )
    return false;
  const l = classifyRootTags(left, "wire"),
    r = classifyRootTags(right, "wire");
  return l.includes("any") || r.includes("any") || l.some((t) => r.includes(t));
}

function canReplaceWinner(candidate: IRNode, winner: IRNode): boolean {
  return (
    candidate !== winner &&
    overlap(candidate, winner) &&
    !(isNodePureIdentity(candidate, undefined) && isNodePureIdentity(winner, undefined))
  );
}

function diffAlternatives(
  before: IRNode,
  after: IRNode,
  loc: string,
  out: SchemaChange[],
  ctx: DiffContext,
) {
  const xor = before.kind === "xor" && after.kind === "xor";
  const paths: string[] = [];
  const old = xor ? before.options : alternatives(before, paths);
  const next = xor ? after.options : alternatives(after);
  // Reserve unchanged branches before pairing two changed branches. A
  // signature is only a matching hint. Every pair still gets a full diff.
  const matches = old.map(() => -1);
  const used = new Set<number>();
  function pair(compare: (left: IRNode, right: IRNode) => boolean) {
    old.forEach((branch, i) => {
      if (matches[i] !== -1) return;
      const j = next.findIndex((other, j) => !used.has(j) && compare(branch, other));
      if (j >= 0) {
        matches[i] = j;
        used.add(j);
      }
    });
  }
  pair((a, b) => a === b);
  pair((a, b) => ctx.branchKey(a) === ctx.branchKey(b));
  // A required tag can still identify a branch after its bounds change.
  pair((a, b) => a.kind === "object" && b.kind === "object" && overlap(a, b));
  pair((a, b) => a.kind === b.kind);

  function canPreempt(candidate: IRNode, j: number, end = old.length) {
    return old.some(
      (winner, k) => k < end && matches[k]! > j && canReplaceWinner(candidate, winner),
    );
  }
  let reordered = false;
  old.forEach((branch, i) => {
    const j = matches[i]!;
    if (j < 0) {
      out.push({
        severity: "breaking",
        path: loc,
        code: "removed_union_branch",
        message: `Removed ${after.kind} branch (${branch.kind})`,
      });
      return;
    }
    const candidate = next[j]!;
    const start = out.length;
    if (!xor && !reordered) reordered = canPreempt(candidate, j, i);
    if (branch === candidate) return;
    const routes = !xor && ctx.observe !== "none" && canPreempt(candidate, j);
    const branchPath = xor ? `${loc}|${i}` : loc + paths[i]!;
    (routes ? diffRouted : diffNodes)(branch, candidate, branchPath, out, ctx);
    if (
      xor &&
      start !== out.length &&
      next.some((other, k) => j !== k && overlap(candidate, other))
    ) {
      for (let n = start; n < out.length; n++) {
        const change = out[n]!;
        if (change.severity === "safe" && changesMembership(change))
          out[n] = {
            ...change,
            severity: "breaking",
            code: "xor_overlap",
            message: `Widening an XOR branch may cause multiple matches. ${change.message}`,
          };
      }
    }
  });
  next.forEach((candidate, j) => {
    if (used.has(j)) return;
    const conflicts = xor && old.some((winner) => overlap(candidate, winner));
    const routes = !xor && ctx.observe !== "none" && canPreempt(candidate, j);
    out.push(
      projection(
        {
          severity: conflicts ? "breaking" : "safe",
          path: loc,
          code: "added_union_branch",
          message: `Added ${after.kind} branch (${candidate.kind})`,
        },
        routes,
      ),
    );
  });
  if (reordered)
    out.push(
      projection(
        {
          severity: "safe",
          path: loc,
          code: "union_priority_changed",
          message: "Branch priority may change which conversion runs",
        },
        ctx.observe !== "none",
      ),
    );
}

function diffNodes(
  rawBefore: IRNode,
  rawAfter: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent = false,
): void {
  if (rawBefore === rawAfter) return;
  // A comparison within an active lazy cycle may rely on an ancestor.
  if (ctx.activePairs.size) return compareNodes(rawBefore, rawAfter, path, out, ctx, wasAbsent);
  const pair = `${getNodeId(ctx, rawBefore)}->${getNodeId(ctx, rawAfter)}`;
  if (ctx.unchanged.has(pair)) return;
  const start = out.length;
  compareNodes(rawBefore, rawAfter, path, out, ctx, wasAbsent);
  if (out.length === start) ctx.unchanged.add(pair);
}

function compareNodes(
  rawBefore: IRNode,
  rawAfter: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent = false,
): void {
  const loc = path.length > 0 ? path : "<root>";
  const before = unwrapReadonly(rawBefore);
  const after = unwrapReadonly(rawAfter);

  if (before.meta?.description !== after.meta?.description) {
    out.push({
      severity: "info",
      path: loc,
      code: "meta_changed",
      message: `Description changed from ${JSON.stringify(before.meta?.description ?? null)} to ${JSON.stringify(after.meta?.description ?? null)}`,
    });
  }
  if ((before.meta?.deprecated === true) !== (after.meta?.deprecated === true)) {
    out.push({
      severity: "info",
      path: loc,
      code: "meta_changed",
      message: after.meta?.deprecated ? "Marked as deprecated" : "Removed deprecated flag",
    });
  }

  // Scoped cycle-safe lazy resolution (backtracks activePairs so sibling fields are never skipped!)
  if (before.kind === "lazy" || after.kind === "lazy") {
    // Re-entering through a fallback or a different observer changes which
    // widenings matter. Each node pair has only finitely many such contexts.
    const pairKey = `${getNodeId(ctx, before)}->${getNodeId(ctx, after)}:${ctx.observe}:${ctx.routed}`;
    if (ctx.activePairs.has(pairKey)) return;
    ctx.activePairs.add(pairKey);
    try {
      const bNext = before.kind === "lazy" ? before.getter().__ir : before;
      const aNext = after.kind === "lazy" ? after.getter().__ir : after;
      diffNodes(bNext, aNext, path, out, ctx);
    } finally {
      ctx.activePairs.delete(pairKey);
    }
    return;
  }

  // Wrapper widenings / narrowings across kinds
  if (before.kind !== after.kind) {
    if (after.kind === "union") return diffAlternatives(before, after, loc, out, ctx);
    if (after.kind === "nullable" || after.kind === "undefinable") {
      const nullable = after.kind === "nullable";
      const tags = classifyRootTags(before, "wire");
      const mayBypass = tags.includes("any") || tags.includes(nullable ? "null" : "undefined");
      out.push(
        projection(
          {
            severity: "safe",
            path: loc,
            code: nullable ? "widened_nullable" : "widened_undefinable",
            message: `Widened type to accept ${nullable ? "null" : "undefined"}`,
          },
          ctx.observe !== "none" && mayBypass && !isNodePureIdentity(before, undefined),
        ),
      );
      diffNodes(before, after.inner, path, out, ctx);
      return;
    }
    if (before.kind === "nullable") {
      out.push({
        severity: "breaking",
        path: loc,
        code: "narrowed_nullable",
        message: "Removed null from accepted type",
      });
      diffNodes(before.inner, after, path, out, ctx);
      return;
    }
    if (after.kind === "default") {
      const replacesOldValue = wasAbsent || canAcceptUndefined(before);
      out.push(
        projection(
          {
            severity: after.isFactory && replacesOldValue ? "breaking" : "safe",
            path: loc,
            code: "added_default",
            message:
              after.isFactory && replacesOldValue
                ? "A new default factory can throw on undefined"
                : "Added default fallback value",
          },
          ctx.observe !== "none" && replacesOldValue,
        ),
      );
      diffNodes(before, after.inner, path, out, ctx);
      return;
    }
    if (before.kind === "default") {
      out.push({
        severity: "breaking",
        path: loc,
        code: "removed_default",
        message: "Removed default fallback value (input can no longer omit/pass undefined)",
      });
      diffNodes(before.inner, after, path, out, ctx);
      return;
    }
    if (before.kind === "literal" && after.kind === "enum") {
      const covered =
        typeof before.value !== "boolean" &&
        typeof before.value !== "bigint" &&
        after.values.includes(before.value);
      out.push({
        severity: covered ? "safe" : "breaking",
        path: loc,
        code: covered ? "widened_literal_to_enum" : "type_changed",
        message: covered
          ? `Widened literal ${typeof before.value === "bigint" ? String(before.value) + "n" : JSON.stringify(before.value)} to enum [${after.values.map((v) => JSON.stringify(v)).join(", ")}]`
          : `Changed literal ${typeof before.value === "bigint" ? String(before.value) + "n" : JSON.stringify(before.value)} to incompatible enum`,
      });
      return;
    }
    out.push({
      severity: "breaking",
      path: loc,
      code: "type_changed",
      message: `Changed type from '${before.kind}' to '${after.kind}'`,
    });
    return;
  }

  switch (before.kind) {
    case "string": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "minLength", out);
      compareMaxBound(before.max, a.max, loc, "maxLength", out);
      if (before.format !== a.format) {
        out.push({
          severity: a.format === undefined ? "safe" : "breaking",
          path: loc,
          code: "format_changed",
          message: `String format changed from ${before.format ?? "none"} to ${a.format ?? "none"}`,
        });
      }
      const bp = before.pattern ? patternKey(before.pattern) : undefined;
      const ap = a.pattern ? patternKey(a.pattern) : undefined;
      if (bp !== ap) {
        out.push({
          severity: ap === undefined ? "safe" : "breaking",
          path: loc,
          code: "pattern_changed",
          message: `String pattern changed from ${bp ?? "none"} to ${ap ?? "none"}`,
        });
      }
      for (const field of ["startsWith", "endsWith", "includes"] as const) {
        if (before[field] !== a[field]) {
          out.push({
            severity: a[field] === undefined ? "safe" : "breaking",
            path: loc,
            code: `${field}_changed`,
            message: `String ${field} changed from ${JSON.stringify(before[field] ?? null)} to ${JSON.stringify(a[field] ?? null)}`,
          });
        }
      }
      return;
    }
    case "number": {
      const a = after as typeof before;
      compareNumberLower(
        effectiveLower(before.min, before.exclusiveMin),
        effectiveLower(a.min, a.exclusiveMin),
        loc,
        out,
      );
      compareNumberUpper(
        effectiveUpper(before.max, before.exclusiveMax),
        effectiveUpper(a.max, a.exclusiveMax),
        loc,
        out,
      );
      if (before.finite !== a.finite) {
        out.push({
          severity: a.finite ? "breaking" : "safe",
          path: loc,
          code: "finite_changed",
          message: a.finite
            ? "Restricted number to finite values only (rejects Infinity)"
            : "Relaxed finite number constraint to allow Infinity",
        });
      }
      if (before.int !== a.int) {
        out.push({
          severity: a.int ? "breaking" : "safe",
          path: loc,
          code: "int_changed",
          message: a.int
            ? "Restricted number to integer only"
            : "Relaxed integer constraint to float",
        });
      }
      if (before.safeInt !== a.safeInt) {
        out.push({
          severity: a.safeInt ? "breaking" : "safe",
          path: loc,
          code: "safe_int_changed",
          message: a.safeInt
            ? "Restricted number to safe integer"
            : "Relaxed safe integer constraint",
        });
      }
      if (before.multipleOf !== a.multipleOf) {
        out.push({
          severity: a.multipleOf === undefined ? "safe" : "breaking",
          path: loc,
          code: "multiple_of_changed",
          message: `multipleOf changed from ${before.multipleOf ?? "none"} to ${a.multipleOf ?? "none"}`,
        });
      }
      return;
    }
    case "bigint": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "min", out);
      compareMaxBound(before.max, a.max, loc, "max", out);
      return;
    }
    case "date": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "minDate", out);
      compareMaxBound(before.max, a.max, loc, "maxDate", out);
      return;
    }
    case "blob": {
      const a = after as typeof before;
      if (before.file !== a.file) {
        out.push({
          severity: a.file ? "breaking" : "safe",
          path: loc,
          code: a.file ? "narrowed_blob_to_file" : "widened_file_to_blob",
          message: a.file ? "Narrowed Blob to require File" : "Widened File to accept any Blob",
        });
      }
      compareMinBound(before.minSize, a.minSize, loc, "minSize", out);
      compareMaxBound(before.maxSize, a.maxSize, loc, "maxSize", out);
      if (before.mime === undefined && a.mime !== undefined) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "added_mime_restriction",
          message: `Added MIME restriction (${a.mime.join(", ")})`,
        });
      } else if (before.mime !== undefined && a.mime === undefined) {
        out.push({
          severity: "safe",
          path: loc,
          code: "removed_mime_restriction",
          message: "Removed MIME restriction",
        });
      } else if (before.mime !== undefined && a.mime !== undefined) {
        const covered = (rule: string, allowed: readonly string[]): boolean => {
          if (allowed.includes(rule)) return true;
          const semi = rule.indexOf(";");
          const essence = semi === -1 ? rule : rule.slice(0, semi);
          const slash = essence.indexOf("/");
          const hasValidSlash =
            slash > 0 &&
            slash < essence.length - 1 &&
            essence.indexOf("/", slash + 1) === -1 &&
            !/\s/.test(essence);
          if (!hasValidSlash) return false;
          if (allowed.includes("*/*")) return true;
          if (rule === "*/*") return false;
          if (semi !== -1 && allowed.includes(essence)) return true;
          if (!essence.endsWith("/*")) {
            const prefix = essence.slice(0, slash);
            if (prefix !== "*" && allowed.includes(`${prefix}/*`)) return true;
          }
          return false;
        };
        for (const m of before.mime) {
          if (!covered(m, a.mime)) {
            out.push({
              severity: "breaking",
              path: loc,
              code: "removed_mime_type",
              message: `Removed allowed MIME type ${JSON.stringify(m)}`,
            });
          }
        }
        for (const m of a.mime) {
          if (!covered(m, before.mime)) {
            out.push({
              severity: "safe",
              path: loc,
              code: "added_mime_type",
              message: `Added allowed MIME type ${JSON.stringify(m)}`,
            });
          }
        }
      }
      return;
    }
    case "uint8array": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "min", out);
      compareMaxBound(before.max, a.max, loc, "max", out);
      return;
    }
    case "literal": {
      const a = after as typeof before;
      if (before.value !== a.value) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "literal_changed",
          message: `Literal value changed from ${String(before.value)} to ${String(a.value)}`,
        });
      }
      return;
    }
    case "enum": {
      const a = after as typeof before;
      const bSet = new Set(before.values);
      const aSet = new Set(a.values);
      for (const v of before.values) {
        if (!aSet.has(v)) {
          out.push({
            severity: "breaking",
            path: loc,
            code: "removed_enum_value",
            message: `Removed allowed enum value ${JSON.stringify(v)}`,
          });
        }
      }
      for (const v of a.values) {
        if (!bSet.has(v)) {
          out.push({
            severity: "safe",
            path: loc,
            code: "added_enum_value",
            message: `Added allowed enum value ${JSON.stringify(v)}`,
          });
        }
      }
      return;
    }
    case "object": {
      const a = after as ObjectNode;
      const mayOverflow =
        a.maxProps !== undefined && (a.extraKeys === "passthrough" || a.props.length > a.maxProps);
      // For a homogeneous unique array, deleting the newly retained keys
      // recovers each old projection. This argument applies only at this row.
      const extensionObserved = ctx.observe === "structure" || ctx.observe === "value";
      const childContext = ctx.observe === "uniqueRows" ? observing(ctx, "structure") : ctx;
      const restoresExtras = before.extraKeys === "strip" && a.extraKeys === "passthrough";
      const defaults = a.props.some((p) => hasPropertyDefault(p.schema));
      if (before.extraKeys !== a.extraKeys) {
        const tightened =
          EXTRA_KEYS_RANK[a.extraKeys] < EXTRA_KEYS_RANK[before.extraKeys] ||
          (restoresExtras && mayOverflow && defaults);
        out.push(
          projection(
            {
              severity: tightened ? "breaking" : "safe",
              path: loc,
              code: "extra_keys_changed",
              message: `extraKeys changed from '${before.extraKeys}' to '${a.extraKeys}'`,
            },
            (restoresExtras && extensionObserved) ||
              (a.extraKeys === "passthrough" && ctx.observe === "value"),
          ),
        );
      }
      compareMinBound(before.minProps, a.minProps, loc, "minProps", out);
      compareMaxBound(before.maxProps, a.maxProps, loc, "maxProps", out);

      const bMap = new Map(before.props.map((p) => [p.key, p]));
      const aMap = new Map(a.props.map((p) => [p.key, p]));
      const sharedKeys = a.props.filter((p) => bMap.has(p.key));
      if (before.props.filter((p) => aMap.has(p.key)).some((p, i) => p.key !== sharedKeys[i]!.key))
        out.push(
          projection(
            {
              severity: "safe",
              path: loc,
              code: "field_order_changed",
              message: "Field order may change the projected key order",
            },
            ctx.observe === "value",
          ),
        );

      for (const [key, bp] of bMap) {
        const propPath = joinPath(path, key);
        const ap = aMap.get(key);
        if (ap === undefined) {
          out.push({
            severity: "breaking",
            path: propPath,
            code: bp.optional ? "removed_optional_field" : "removed_required_field",
            message: `Removed ${bp.optional ? "optional" : "required"} field '${key}'`,
          });
          continue;
        }
        const bInputOptional = bp.optional;
        const aInputOptional = ap.optional;
        if (bInputOptional && !aInputOptional) {
          out.push({
            severity: "breaking",
            path: propPath,
            code: "optional_to_required",
            message: `Field '${key}' changed from optional to required`,
          });
        } else if (!bInputOptional && aInputOptional) {
          out.push({
            severity: "safe",
            path: propPath,
            code: "required_to_optional",
            message: `Field '${key}' changed from required to optional`,
          });
        }
        const materializes =
          bp.optional && !hasPropertyDefault(bp.schema) && hasPropertyDefault(ap.schema);
        if (mayOverflow && materializes)
          out.push({
            severity: "breaking",
            path: propPath,
            code: "default_size_changed",
            message: "Materializing a default may exceed maxProps",
          });
        diffNodes(bp.schema, ap.schema, propPath, out, childContext, materializes);
      }

      for (const [key, ap] of aMap) {
        if (bMap.has(key)) continue;
        const propPath = joinPath(path, key);
        const aInputOptional = ap.optional;
        const field = unwrapReadonly(ap.schema);
        const materializes = hasPropertyDefault(field);
        // A newly declared key can be present with any value on an open wire.
        // A default also runs on absence, including any outer callbacks.
        const acceptsPresent =
          before.extraKeys === "reject" ||
          field.kind === "unknown" ||
          (field.kind === "catch" && !field.isFactory);
        const acceptsAbsent =
          aInputOptional && (!materializes || (field.kind === "default" && !field.isFactory));
        const addsProjectedKey = materializes || (before.extraKeys === "strip" && defaults);
        const affectsOldValues =
          before.extraKeys === "passthrough"
            ? ctx.observe === "value" || (ctx.observe !== "none" && field.kind !== "unknown")
            : extensionObserved && (materializes || before.extraKeys === "strip");
        out.push(
          projection(
            {
              severity:
                acceptsPresent && acceptsAbsent && !(mayOverflow && addsProjectedKey)
                  ? "safe"
                  : "breaking",
              path: propPath,
              code: aInputOptional ? "added_optional_field" : "added_required_field",
              message: `Added ${aInputOptional ? "optional" : "required"} field '${key}'`,
            },
            affectsOldValues,
          ),
        );
      }
      return;
    }
    case "array": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "minItems", out);
      compareMaxBound(before.max, a.max, loc, "maxItems", out);
      if (before.unique !== a.unique) {
        out.push({
          severity: a.unique ? "breaking" : "safe",
          path: loc,
          code: "unique_changed",
          message: a.unique ? "Added unique items constraint" : "Removed unique items constraint",
        });
      }
      const checksPairs = a.unique && (before.max === undefined || before.max > 1);
      let itemContext = ctx;
      if (checksPairs && ctx.observe === "none") {
        const rows = before.item.kind === "object" && a.item.kind === "object";
        itemContext = { ...ctx, observe: rows ? "uniqueRows" : "structure" };
      }
      diffNodes(before.item, a.item, `${loc}[]`, out, itemContext);
      return;
    }
    case "tuple": {
      const a = after as typeof before;
      if (before.items.length !== a.items.length) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "tuple_length_changed",
          message: `Tuple length changed from ${before.items.length} to ${a.items.length}`,
        });
      }
      const minLen = Math.min(before.items.length, a.items.length);
      for (let i = 0; i < minLen; i++) {
        diffNodes(before.items[i]!, a.items[i]!, `${loc}[${i}]`, out, ctx);
      }
      if (before.rest !== undefined && a.rest !== undefined) {
        diffNodes(before.rest, a.rest, `${loc}[...rest]`, out, ctx);
      } else if (before.rest !== undefined && a.rest === undefined) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "removed_tuple_rest",
          message: "Removed tuple rest element",
        });
      } else if (before.rest === undefined && a.rest !== undefined) {
        out.push({
          severity: "safe",
          path: loc,
          code: "added_tuple_rest",
          message: "Added tuple rest element",
        });
      }
      return;
    }
    case "record": {
      const a = after as typeof before;
      if (Boolean(before.plainObject) !== Boolean(a.plainObject)) {
        out.push({
          severity: a.plainObject ? "breaking" : "safe",
          path: loc,
          code: a.plainObject
            ? "narrowed_record_to_plain_object"
            : "widened_record_from_plain_object",
          message: a.plainObject
            ? "Narrowed record to accept only plain objects"
            : "Widened plain-object record to accept any non-array object",
        });
      }
      compareMinBound(before.minProps, a.minProps, loc, "minProps", out);
      compareMaxBound(before.maxProps, a.maxProps, loc, "maxProps", out);
      diffNodes(
        before.key,
        a.key,
        `${loc}.<key>`,
        out,
        before.maxProps === undefined || before.maxProps > 1 ? observing(ctx, "structure") : ctx,
      );
      diffNodes(before.value, a.value, `${loc}.<value>`, out, ctx);
      return;
    }
    case "map": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "min", out);
      compareMaxBound(before.max, a.max, loc, "max", out);
      diffNodes(
        before.key,
        a.key,
        `${loc}.<key>`,
        out,
        (a.min ?? 0) > 1 ? observing(ctx, "structure") : ctx,
      );
      diffNodes(before.value, a.value, `${loc}.<value>`, out, ctx);
      return;
    }
    case "set": {
      const a = after as typeof before;
      compareMinBound(before.min, a.min, loc, "min", out);
      compareMaxBound(before.max, a.max, loc, "max", out);
      diffNodes(
        before.item,
        a.item,
        `${loc}.<item>`,
        out,
        (a.min ?? 0) > 1 ? observing(ctx, "structure") : ctx,
      );
      return;
    }
    case "instanceof": {
      const a = after as typeof before;
      if (before.ctor !== a.ctor) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "instanceof_changed",
          message: `instanceOf constructor changed from '${before.name}' to '${a.name}'`,
        });
      }
      return;
    }
    case "custom": {
      const a = after as typeof before;
      if (before.name !== a.name || before.predicate !== a.predicate) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "custom_changed",
          message: `Custom predicate changed from '${before.name}' to '${a.name}'`,
        });
      }
      return;
    }
    case "optional":
    case "nullable":
    case "undefinable":
      diffNodes(before.inner, (after as typeof before).inner, path, out, ctx);
      return;
    case "default":
    case "catch": {
      const a = after as typeof before;
      const oldValue = before.kind === "default" ? before.defaultValue : before.fallbackValue;
      const newValue = a.kind === "default" ? a.defaultValue : a.fallbackValue;
      if (!Object.is(oldValue, newValue)) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "fallback_changed",
          message: "Changed fallback may affect refinements or uniqueness after decoding",
        });
      }
      (before.kind === "catch" ? diffRouted : diffNodes)(before.inner, a.inner, path, out, ctx);
      return;
    }
    case "refine": {
      const a = after as typeof before;
      if (before.check.fn !== a.check.fn) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "refine_changed",
          message: `Refinement predicate changed from '${before.check.id}' to '${a.check.id}'`,
        });
      }
      diffNodes(before.inner, a.inner, path, out, observing(ctx, "value"), wasAbsent);
      return;
    }
    case "transform": {
      const a = after as typeof before;
      if (before.builtin !== a.builtin || (before.builtin === undefined && before.fn !== a.fn)) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "transform_changed",
          message: `Transform function changed from '${before.name}' to '${a.name}'`,
        });
      }
      diffNodes(before.inner, a.inner, path, out, observing(ctx, "value"), wasAbsent);
      diffNodes(before.output, a.output, path, out, ctx);
      return;
    }
    case "codec": {
      const a = after as typeof before;
      if (
        before.name !== a.name ||
        before.builtin !== a.builtin ||
        (before.builtin === undefined && (before.decode !== a.decode || before.encode !== a.encode))
      ) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "codec_changed",
          message:
            before.name === a.name
              ? `Codec '${a.name}' implementation changed`
              : `Codec changed from '${before.name}' to '${a.name}'`,
        });
      }
      diffNodes(before.wire, a.wire, path, out, observing(ctx, "value"));
      diffNodes(before.domain, a.domain, path, out, ctx);
      return;
    }
    case "union":
    case "xor":
      return diffAlternatives(before, after, loc, out, ctx);
    case "conditional": {
      const a = after as typeof before;
      // Any change to condition (even relaxing!) can route previously-valid inputs into the opposite branch
      const condChanges: SchemaChange[] = [];
      diffNodes(before.condition, a.condition, `${loc}<if>`, condChanges, {
        ...ctx,
        observe: "none",
        routed: false,
      });
      for (const ch of condChanges) {
        if (ch.severity !== "info" && changesMembership(ch)) {
          out.push({
            severity: "breaking",
            path: ch.path,
            code: "conditional_condition_changed",
            message: `Conditional predicate changed (may re-route inputs between then/else): ${ch.message}`,
          });
        } else {
          out.push(ch);
        }
      }
      if (before.thenBranch !== undefined && a.thenBranch !== undefined) {
        diffNodes(before.thenBranch, a.thenBranch, `${loc}<then>`, out, ctx);
      } else if (before.thenBranch !== a.thenBranch) {
        out.push({
          severity: "breaking",
          path: `${loc}<then>`,
          code: "conditional_branch_changed",
          message: "Conditional 'then' branch was added or removed",
        });
      }
      if (before.elseBranch !== undefined && a.elseBranch !== undefined) {
        diffNodes(before.elseBranch, a.elseBranch, `${loc}<else>`, out, ctx);
      } else if (before.elseBranch !== a.elseBranch) {
        out.push({
          severity: "breaking",
          path: `${loc}<else>`,
          code: "conditional_branch_changed",
          message: "Conditional 'else' branch was added or removed",
        });
      }
      return;
    }
    case "intersection": {
      const a = after as typeof before;
      diffNodes(before.left, a.left, `${loc}&L`, out, observing(ctx, "structure"));
      diffNodes(before.right, a.right, `${loc}&R`, out, observing(ctx, "structure"));
      return;
    }
    default:
      return;
  }
}

export function diffSchemas(before: AnySchema, after: AnySchema): SchemaDiff {
  const changes: SchemaChange[] = [];
  const ctx: DiffContext = {
    branchKey: createBranchKey(),
    unchanged: new Set(),
    nodeIds: new Map(),
    observe: "none",
    routed: false,
    activePairs: new Set<string>(),
  };
  diffNodes(before.__ir, after.__ir, "", changes, ctx);

  const breaking = changes.filter((c) => c.severity === "breaking");
  const safe = changes.filter((c) => c.severity === "safe");
  const info = changes.filter((c) => c.severity === "info");

  const summary =
    changes.length === 0
      ? "NO CHANGES DETECTED"
      : `${breaking.length === 0 ? "COMPATIBLE" : "BREAKING"}: ${breaking.length} breaking, ${safe.length} safe, ${info.length} info\n` +
        changes.map((c) => `[${c.severity.toUpperCase()}] ${c.path}: ${c.message}`).join("\n");

  return {
    compatible: breaking.length === 0,
    breaking,
    safe,
    info,
    changes,
    summary,
  };
}
