import { patternKey, type TemplatePart, type StringPattern } from "../../ir/template.ts";
import { isEncodableNode, isNodePureIdentity, visitChildren, walkNodes } from "../../ir/walk.ts";
import { collectIrDeps } from "../../ir/deps.ts";
import type { AnySchema, IRNode, LiteralValue, NumberNode } from "../../ir/nodes.ts";

export type SchemaCompileErrorCode = "unsatisfiable" | "redos_risk" | "unguarded_recursion";

export class SchemaCompileError extends Error {
  readonly path: string;
  readonly code: SchemaCompileErrorCode;

  constructor(message: string, path: string, code: SchemaCompileErrorCode = "unsatisfiable") {
    super(path.length > 0 ? `[${path}] ${message}` : message);
    this.name = "SchemaCompileError";
    this.path = path;
    this.code = code;
  }
}

export interface CompileWarning {
  readonly path: string;
  readonly code: "potential_redos" | "dead_union_branch";
  readonly message: string;
}

export interface AnalyzeOptions {
  readonly rejectReDoS?: boolean;
}

export interface DepEntry {
  readonly id: string;
  readonly value: unknown;
}

export interface AnalyzedSchema {
  readonly root: IRNode;
  readonly lazyDefs: ReadonlyMap<string, IRNode>;
  readonly lazyFnIds: ReadonlyMap<string, string>;
  readonly regexps: readonly StringPattern[];
  readonly regexpIndex: ReadonlyMap<string, number>;
  readonly deps: readonly DepEntry[];
  readonly depIndex: ReadonlyMap<unknown, number>;
  readonly isPureIdentity: boolean;
  readonly isEncodable: boolean;
  readonly warnings: readonly CompileWarning[];
}

function sanitizeLazyId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_$]/g, "_");
  return /^[0-9]/.test(cleaned) || cleaned.length === 0 ? `_${cleaned}` : cleaned;
}

/**
 * Inspects a `{...}` quantifier starting at `src[idx] === '{'`.
 * Returns `{ isVariable, endIdx }` where `isVariable` is false for fixed counts like `{4}` or `{2}`,
 * and true for unbounded/variable ranges like `{1,}`, `{1,10}`.
 */
function parseBraceQuantifier(
  src: string,
  idx: number,
): { isVariable: boolean; endIdx: number } | null {
  let j = idx + 1;
  const startMin = j;
  while (j < src.length && src[j]! >= "0" && src[j]! <= "9") j++;
  if (j === startMin) return null;
  if (src[j] === "}") return { isVariable: false, endIdx: j };
  if (src[j] !== ",") return null;
  const minVal = Number.parseInt(src.slice(startMin, j), 10);
  j++;
  const startMax = j;
  while (j < src.length && src[j]! >= "0" && src[j]! <= "9") j++;
  if (src[j] !== "}") return null;
  if (j === startMax) return { isVariable: true, endIdx: j }; // {m,} unbounded
  const maxVal = Number.parseInt(src.slice(startMax, j), 10);
  return { isVariable: minVal !== maxVal, endIdx: j };
}

/**
 * Static heuristic for catastrophic backtracking (ReDoS):
 * 1. Nested variable/unbounded quantifiers like `(a+)+`, `([a-z]+)*`, `(.*a){2,}` — while NOT falsely
 *    flagging fixed-length sub-atoms like `(?:[A-Za-z0-9+/]{4})*` (base64) or `(?:[0-9]{2}-){3}`.
 * 2. Overlapping alternation inside an unbounded quantifier like `(a|a)+` or `(a|aa)+`.
 * 3. Adjacent unbounded wildcards like `.*.*` or `.+.+`.
 */
export function detectReDoSRisk(re: StringPattern): string | null {
  // Templates execute the parts independently. Only custom expressions run
  // user-defined regexes. The JSON Schema projection is never executed here.
  if ("parts" in re) {
    function inspect(parts: readonly TemplatePart[]): string | null {
      for (const part of parts) {
        if (typeof part === "string") continue;
        const risk =
          "base" in part
            ? inspect([part.base])
            : "expression" in part
              ? detectReDoSRisk(part.expression)
              : "parts" in part
                ? inspect(part.parts)
                : "anyOf" in part
                  ? inspect(part.anyOf)
                  : null;
        if (risk) return risk;
      }
      return null;
    }
    return inspect(re.parts);
  }
  const src = re.source;
  const groupStack: { hasVarQuant: boolean; startIdx: number; hasTopAlt: boolean }[] = [];
  let inClass = false;

  // Adjacent unbounded wildcards `.*.*` / `.+.+` / `.*.+`
  if (/(?<!\\)\.[*+]\??(?<!\\)\.[*+]/.test(src)) {
    return `Pattern /${src}/${re.flags} contains adjacent unbounded wildcards (potential ReDoS)`;
  }

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      let bodyStart = i + 1;
      if (src[bodyStart] === "?") {
        if (src[bodyStart + 1] === ":") bodyStart += 2;
      }
      groupStack.push({ hasVarQuant: false, startIdx: bodyStart, hasTopAlt: false });
      continue;
    }
    if (ch === "|" && groupStack.length > 0) {
      groupStack[groupStack.length - 1]!.hasTopAlt = true;
      continue;
    }
    if (ch === ")") {
      const frame = groupStack.pop();
      if (frame === undefined) continue;
      const next = src[i + 1];
      let outerVarQuant = false;
      if (next === "+" || next === "*") {
        outerVarQuant = true;
      } else if (next === "{") {
        const q = parseBraceQuantifier(src, i + 1);
        if (q !== null && q.isVariable) outerVarQuant = true;
      }

      if (frame.hasVarQuant && outerVarQuant) {
        return `Pattern /${src}/${re.flags} contains nested quantifiers (potential ReDoS)`;
      }

      // Check overlapping alternation inside an unbounded quantifier: e.g. (a|a)+, (a|aa)+, (ab|a)+
      if (frame.hasTopAlt && outerVarQuant) {
        const groupBody = src.slice(frame.startIdx, i);
        const alts = groupBody.split("|");
        if (alts.length >= 2 && alts.every((a) => !a.includes("(") && !a.includes("["))) {
          for (let a = 0; a < alts.length; a++) {
            for (let b = a + 1; b < alts.length; b++) {
              const s1 = alts[a]!;
              const s2 = alts[b]!;
              if (s1.length > 0 && s2.length > 0 && (s1.startsWith(s2) || s2.startsWith(s1))) {
                return `Pattern /${src}/${re.flags} contains overlapping alternation inside quantifier (potential ReDoS)`;
              }
            }
          }
        }
      }

      if ((frame.hasVarQuant || outerVarQuant) && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasVarQuant = true;
      }
      continue;
    }
    if ((ch === "+" || ch === "*") && groupStack.length > 0) {
      groupStack[groupStack.length - 1]!.hasVarQuant = true;
    } else if (ch === "{" && groupStack.length > 0) {
      const q = parseBraceQuantifier(src, i);
      if (q !== null) {
        if (q.isVariable) {
          groupStack[groupStack.length - 1]!.hasVarQuant = true;
        }
        i = q.endIdx;
      }
    }
  }
  return null;
}

function normalizeGraph(input: IRNode, opts: AnalyzeOptions) {
  const lazyDefs = new Map<string, IRNode>();
  const lazyGetters = new Map<string, () => AnySchema>();
  const visitingLazy = new Set<string>();
  const warnings: CompileWarning[] = [];

  const normalized = new Map<IRNode, IRNode>();
  function normalizeNode(node: IRNode, path: string): IRNode {
    const cached = normalized.get(node);
    if (cached) return cached;
    const count = warnings.length;
    const result = normalize(node, path);
    // Diagnostics refer to the current path. Replay only affected subgraphs.
    if (warnings.length === count) normalized.set(node, result);
    return result;
  }

  function normalize(node: IRNode, path: string): IRNode {
    switch (node.kind) {
      case "string": {
        if (node.min !== undefined && (!Number.isInteger(node.min) || node.min < 0)) {
          throw new SchemaCompileError(
            `Invalid string min length: ${node.min}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.max !== undefined && (!Number.isInteger(node.max) || node.max < 0)) {
          throw new SchemaCompileError(
            `Invalid string max length: ${node.max}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable string length range: min (${node.min}) > max (${node.max})`,
            path,
            "unsatisfiable",
          );
        }
        if (node.pattern !== undefined) {
          const risk = detectReDoSRisk(node.pattern);
          if (risk !== null) {
            if (opts.rejectReDoS) {
              throw new SchemaCompileError(risk, path, "redos_risk");
            }
            warnings.push({ path, code: "potential_redos", message: risk });
          }
        }
        return node;
      }
      case "number": {
        const low =
          node.min !== undefined && node.exclusiveMin !== undefined
            ? Math.max(node.min, node.exclusiveMin)
            : (node.min ?? node.exclusiveMin);
        const high =
          node.max !== undefined && node.exclusiveMax !== undefined
            ? Math.min(node.max, node.exclusiveMax)
            : (node.max ?? node.exclusiveMax);

        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable number range: min (${node.min}) > max (${node.max})`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.exclusiveMin !== undefined &&
          node.max !== undefined &&
          node.exclusiveMin >= node.max
        ) {
          throw new SchemaCompileError(
            `Unsatisfiable number range: exclusiveMin (${node.exclusiveMin}) >= max (${node.max})`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.min !== undefined &&
          node.exclusiveMax !== undefined &&
          node.min >= node.exclusiveMax
        ) {
          throw new SchemaCompileError(
            `Unsatisfiable number range: min (${node.min}) >= exclusiveMax (${node.exclusiveMax})`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.exclusiveMin !== undefined &&
          node.exclusiveMax !== undefined &&
          node.exclusiveMin >= node.exclusiveMax
        ) {
          throw new SchemaCompileError(
            `Unsatisfiable number range: exclusiveMin (${node.exclusiveMin}) >= exclusiveMax (${node.exclusiveMax})`,
            path,
            "unsatisfiable",
          );
        }
        if (node.int && low !== undefined && high !== undefined) {
          const minInt =
            node.exclusiveMin !== undefined && low === node.exclusiveMin
              ? Math.floor(low) + 1
              : Math.ceil(low);
          const maxInt =
            node.exclusiveMax !== undefined && high === node.exclusiveMax
              ? Math.ceil(high) - 1
              : Math.floor(high);
          if (minInt > maxInt) {
            throw new SchemaCompileError(
              `Unsatisfiable integer range: no integer exists between ${low} and ${high}`,
              path,
              "unsatisfiable",
            );
          }
        }
        if (
          node.multipleOf !== undefined &&
          (!Number.isFinite(node.multipleOf) || node.multipleOf <= 0)
        ) {
          throw new SchemaCompileError(
            `multipleOf must be a positive finite number`,
            path,
            "unsatisfiable",
          );
        }
        return node;
      }
      case "bigint": {
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable bigint range: ${node.min} > ${node.max}`,
            path,
            "unsatisfiable",
          );
        }
        return node;
      }
      case "date": {
        if (node.min !== undefined && Number.isNaN(node.min)) {
          throw new SchemaCompileError("Invalid Date min bound (NaN)", path, "unsatisfiable");
        }
        if (node.max !== undefined && Number.isNaN(node.max)) {
          throw new SchemaCompileError("Invalid Date max bound (NaN)", path, "unsatisfiable");
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable Date range: ${new Date(node.min).toISOString()} > ${new Date(node.max).toISOString()}`,
            path,
            "unsatisfiable",
          );
        }
        return node;
      }
      case "blob": {
        if (node.minSize !== undefined && (!Number.isInteger(node.minSize) || node.minSize < 0)) {
          throw new SchemaCompileError(
            `Invalid ${node.file ? "File" : "Blob"} minSize: ${node.minSize}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.maxSize !== undefined && (!Number.isInteger(node.maxSize) || node.maxSize < 0)) {
          throw new SchemaCompileError(
            `Invalid ${node.file ? "File" : "Blob"} maxSize: ${node.maxSize}`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.minSize !== undefined &&
          node.maxSize !== undefined &&
          node.minSize > node.maxSize
        ) {
          throw new SchemaCompileError(
            `Unsatisfiable ${node.file ? "File" : "Blob"} size range: ${node.minSize} > ${node.maxSize}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.mime !== undefined && node.mime.length === 0) {
          throw new SchemaCompileError(
            "Allowed MIME list must contain at least one type",
            path,
            "unsatisfiable",
          );
        }
        return node;
      }
      case "uint8array": {
        if (node.min !== undefined && (!Number.isInteger(node.min) || node.min < 0)) {
          throw new SchemaCompileError(
            `Invalid Uint8Array min byte length: ${node.min}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.max !== undefined && (!Number.isInteger(node.max) || node.max < 0)) {
          throw new SchemaCompileError(
            `Invalid Uint8Array max byte length: ${node.max}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable Uint8Array byte length range: ${node.min} > ${node.max}`,
            path,
            "unsatisfiable",
          );
        }
        return node;
      }
      case "enum": {
        if (node.values.length === 0) {
          throw new SchemaCompileError(
            "Enum must contain at least one value",
            path,
            "unsatisfiable",
          );
        }
        return node;
      }
      case "optional":
      case "nullable":
      case "undefinable":
      case "default":
      case "catch":
      case "readonly":
        return {
          ...node,
          inner: normalizeNode(node.inner, path),
        };
      case "object": {
        if (
          node.minProps !== undefined &&
          (!Number.isInteger(node.minProps) || node.minProps < 0)
        ) {
          throw new SchemaCompileError(
            `Invalid object minProps: ${node.minProps}`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.maxProps !== undefined &&
          (!Number.isInteger(node.maxProps) || node.maxProps < 0)
        ) {
          throw new SchemaCompileError(
            `Invalid object maxProps: ${node.maxProps}`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.minProps !== undefined &&
          node.maxProps !== undefined &&
          node.minProps > node.maxProps
        ) {
          throw new SchemaCompileError(
            `Unsatisfiable object key count: minProps (${node.minProps}) > maxProps (${node.maxProps})`,
            path,
            "unsatisfiable",
          );
        }
        const props = node.props.map((p) => ({
          ...p,
          schema: normalizeNode(p.schema, path ? `${path}.${p.key}` : p.key),
        }));
        return { ...node, props };
      }
      case "array": {
        if (node.min !== undefined && (!Number.isInteger(node.min) || node.min < 0)) {
          throw new SchemaCompileError(
            `Invalid array min length: ${node.min}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.max !== undefined && (!Number.isInteger(node.max) || node.max < 0)) {
          throw new SchemaCompileError(
            `Invalid array max length: ${node.max}`,
            path,
            "unsatisfiable",
          );
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable array length: min (${node.min}) > max (${node.max})`,
            path,
            "unsatisfiable",
          );
        }
        return {
          ...node,
          item: normalizeNode(node.item, `${path}[]`),
        };
      }
      case "tuple": {
        const items = node.items.map((it, idx) => normalizeNode(it, `${path}[${idx}]`));
        return {
          ...node,
          items,
          ...(node.rest !== undefined
            ? {
                rest: normalizeNode(node.rest, `${path}[...]`),
              }
            : {}),
        };
      }
      case "record": {
        if (
          node.minProps !== undefined &&
          (!Number.isInteger(node.minProps) || node.minProps < 0)
        ) {
          throw new SchemaCompileError(
            `Invalid record minProps: ${node.minProps}`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.maxProps !== undefined &&
          (!Number.isInteger(node.maxProps) || node.maxProps < 0)
        ) {
          throw new SchemaCompileError(
            `Invalid record maxProps: ${node.maxProps}`,
            path,
            "unsatisfiable",
          );
        }
        if (
          node.minProps !== undefined &&
          node.maxProps !== undefined &&
          node.minProps > node.maxProps
        ) {
          throw new SchemaCompileError(
            `Unsatisfiable record key count: minProps (${node.minProps}) > maxProps (${node.maxProps})`,
            path,
            "unsatisfiable",
          );
        }
        return {
          ...node,
          key: normalizeNode(node.key, `${path}.<key>`),
          value: normalizeNode(node.value, `${path}.<val>`),
        };
      }
      case "map": {
        if (node.min !== undefined && (!Number.isInteger(node.min) || node.min < 0)) {
          throw new SchemaCompileError(`Invalid Map min size: ${node.min}`, path, "unsatisfiable");
        }
        if (node.max !== undefined && (!Number.isInteger(node.max) || node.max < 0)) {
          throw new SchemaCompileError(`Invalid Map max size: ${node.max}`, path, "unsatisfiable");
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable Map size: min (${node.min}) > max (${node.max})`,
            path,
            "unsatisfiable",
          );
        }
        return {
          ...node,
          key: normalizeNode(node.key, `${path}.<mapKey>`),
          value: normalizeNode(node.value, `${path}.<mapVal>`),
        };
      }
      case "set": {
        if (node.min !== undefined && (!Number.isInteger(node.min) || node.min < 0)) {
          throw new SchemaCompileError(`Invalid Set min size: ${node.min}`, path, "unsatisfiable");
        }
        if (node.max !== undefined && (!Number.isInteger(node.max) || node.max < 0)) {
          throw new SchemaCompileError(`Invalid Set max size: ${node.max}`, path, "unsatisfiable");
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          throw new SchemaCompileError(
            `Unsatisfiable Set size: min (${node.min}) > max (${node.max})`,
            path,
            "unsatisfiable",
          );
        }
        return {
          ...node,
          item: normalizeNode(node.item, `${path}.<setItem>`),
        };
      }
      case "union": {
        const flat: IRNode[] = [];
        const seenLiterals = new Set<LiteralValue>();
        const pushBranch = (b: IRNode): void => {
          const nb = normalizeNode(b, path);
          // Flattening object unions can change the chosen discriminator and
          // the failing path. Only literal groups have no nested diagnostics.
          if (nb.kind === "union" && nb.options.every((o) => o.kind === "literal")) {
            for (const sub of nb.options) pushBranch(sub);
            return;
          }
          if (nb.kind === "literal") {
            if (seenLiterals.has(nb.value)) {
              warnings.push({
                path,
                code: "dead_union_branch",
                message: `Duplicate literal branch ${String(nb.value)} in union is unreachable`,
              });
              return;
            }
            seenLiterals.add(nb.value);
          }
          for (const earlier of flat) {
            const reason = isBranchShadowedBy(earlier, nb);
            if (reason !== null) {
              warnings.push({
                path,
                code: "dead_union_branch",
                message: reason,
              });
              break;
            }
          }
          flat.push(nb);
        };
        for (const opt of node.options) pushBranch(opt);
        if (flat.length === 0) return { kind: "never" };
        // Preserve union node if original had multiple branches so failure code stays `invalid_union` (Ref === AOT)
        if (flat.length === 1 && node.options.length === 1) return flat[0]!;
        return { ...node, options: flat };
      }
      case "xor": {
        const normalized = node.options.map((o) => normalizeNode(o, path));
        if (normalized.length === 0) return { kind: "never" };
        return { ...node, options: normalized };
      }
      case "conditional":
        return {
          ...node,
          condition: normalizeNode(node.condition, `${path}<if>`),
          ...(node.thenBranch !== undefined
            ? {
                thenBranch: normalizeNode(node.thenBranch, `${path}<then>`),
              }
            : {}),
          ...(node.elseBranch !== undefined
            ? {
                elseBranch: normalizeNode(node.elseBranch, `${path}<else>`),
              }
            : {}),
        };
      case "intersection":
        return {
          ...node,
          left: normalizeNode(node.left, path),
          right: normalizeNode(node.right, path),
        };
      case "refine":
        return {
          ...node,
          inner: normalizeNode(node.inner, path),
        };
      case "codec":
        return {
          ...node,
          wire: normalizeNode(node.wire, `${path}<wire>`),
          domain: normalizeNode(node.domain, `${path}<domain>`),
        };
      case "transform":
        return {
          ...node,
          output: normalizeNode(node.output, path),
          inner: normalizeNode(node.inner, path),
        };
      case "lazy": {
        const prevGetter = lazyGetters.get(node.id);
        if (prevGetter !== undefined && prevGetter !== node.getter) {
          throw new SchemaCompileError(
            `Duplicate recursive schema id '${node.id}' bound to two distinct schemas`,
            path,
            "unguarded_recursion",
          );
        }
        lazyGetters.set(node.id, node.getter);
        if (!lazyDefs.has(node.id) && !visitingLazy.has(node.id)) {
          visitingLazy.add(node.id);
          const resolved = normalizeNode(node.getter().__ir, `${path}#${node.id}`);
          lazyDefs.set(node.id, resolved);
          visitingLazy.delete(node.id);
        }
        return node;
      }
      default:
        return node;
    }
  }

  return { root: normalizeNode(input, ""), lazyDefs, warnings };
}

function isUnconstrainedString(n: IRNode): boolean {
  return (
    n.kind === "string" &&
    n.min === undefined &&
    n.max === undefined &&
    n.pattern === undefined &&
    n.format === undefined &&
    n.startsWith === undefined &&
    n.endsWith === undefined &&
    n.includes === undefined
  );
}

function isUnconstrainedFiniteNumber(n: IRNode): n is NumberNode {
  return (
    n.kind === "number" &&
    !n.int &&
    !n.safeInt &&
    n.min === undefined &&
    n.max === undefined &&
    n.exclusiveMin === undefined &&
    n.exclusiveMax === undefined &&
    n.multipleOf === undefined
  );
}

function isBranchShadowedBy(earlier: IRNode, later: IRNode): string | null {
  if (earlier.kind === "unknown") {
    return `Union branch '${later.kind}' is shadowed by earlier 'unknown' branch`;
  }
  if (isUnconstrainedString(earlier)) {
    if (
      later.kind === "string" ||
      (later.kind === "literal" && typeof later.value === "string") ||
      (later.kind === "enum" && later.values.every((v) => typeof v === "string"))
    ) {
      return `Union branch '${later.kind}' is shadowed by earlier unconstrained 'string' branch`;
    }
  }
  if (isUnconstrainedFiniteNumber(earlier)) {
    if (
      (later.kind === "number" && (earlier.finite ? later.finite : true)) ||
      (later.kind === "literal" &&
        typeof later.value === "number" &&
        (!earlier.finite || Number.isFinite(later.value))) ||
      (later.kind === "enum" &&
        later.values.every((v) => typeof v === "number" && (!earlier.finite || Number.isFinite(v))))
    ) {
      return `Union branch '${later.kind}' is shadowed by earlier unconstrained 'number' branch`;
    }
  }
  if (
    earlier.kind === "boolean" &&
    (later.kind === "boolean" || (later.kind === "literal" && typeof later.value === "boolean"))
  ) {
    return `Union branch '${later.kind}' is shadowed by earlier 'boolean' branch`;
  }
  if (earlier.kind === "null" && later.kind === "null") {
    return "Duplicate 'null' branch in union is unreachable";
  }
  if (earlier.kind === "undefined" && later.kind === "undefined") {
    return "Duplicate 'undefined' branch in union is unreachable";
  }
  if (
    earlier.kind === "enum" &&
    later.kind === "literal" &&
    (typeof later.value === "string" || typeof later.value === "number") &&
    earlier.values.includes(later.value)
  ) {
    return `Union literal branch ${JSON.stringify(later.value)} is already covered by earlier enum branch`;
  }
  return null;
}

function canNodeTerminate(
  root: IRNode,
  lazyDefs: ReadonlyMap<string, IRNode>,
  activeLazyIds: ReadonlySet<string>,
): boolean {
  // Results are local to one set of active lazy references. Following
  // another lazy edge starts a new memo table with a different set.
  const known = new Map<IRNode, boolean>();
  function visit(node: IRNode): boolean {
    const result = known.get(node);
    if (result !== undefined) return result;
    const value = compute(node);
    known.set(node, value);
    return value;
  }
  function compute(node: IRNode): boolean {
    switch (node.kind) {
      case "never":
        return false;
      case "nullable":
      case "undefinable":
      case "default":
      case "catch":
        return true;
      // Top-level `optional` only marks object properties; standing alone it does NOT terminate recursion
      case "optional":
      case "readonly":
      case "refine":
        return visit(node.inner);
      case "transform":
        return visit(node.inner) && visit(node.output);
      case "codec":
        return visit(node.wire) && visit(node.domain);
      case "object": {
        // Count fields that can contribute to a finite projected value. Only
        // passthrough objects can meet a lower bound with undeclared keys.
        let available = 0;
        for (const prop of node.props) {
          if (visit(prop.schema)) available++;
          else if (!prop.optional) return false;
        }
        return node.extraKeys === "passthrough" || available >= (node.minProps ?? 0);
      }
      case "array":
      case "set":
        if (node.min === undefined || node.min === 0) return true;
        return visit(node.item);
      case "record":
        if (node.minProps === undefined || node.minProps === 0) return true;
        return visit(node.key) && visit(node.value);
      case "map":
        if (node.min === undefined || node.min === 0) return true;
        return visit(node.key) && visit(node.value);
      case "tuple":
        for (const it of node.items) {
          if (!visit(it)) return false;
        }
        return true;
      case "union":
      case "xor":
        return node.options.some(visit);
      case "conditional":
        // A condition with no witness still terminates by rejecting. Zero-step
        // cycles are checked separately, even in the condition.
        if (!visit(node.condition)) return node.elseBranch === undefined || visit(node.elseBranch);
        if (node.condition.kind === "unknown")
          return node.thenBranch === undefined || visit(node.thenBranch);
        return (
          node.thenBranch === undefined ||
          visit(node.thenBranch) ||
          node.elseBranch === undefined ||
          visit(node.elseBranch)
        );
      case "intersection":
        return visit(node.left) && visit(node.right);
      case "lazy": {
        if (activeLazyIds.has(node.id)) return false;
        const def = lazyDefs.get(node.id);
        if (def === undefined) return true;
        const next = new Set(activeLazyIds);
        next.add(node.id);
        return canNodeTerminate(def, lazyDefs, next);
      }
      default:
        return true;
    }
  }

  return visit(root);
}

// A cycle without a structural descent re-enters the same schema on
// the same value. Check the graph with all container edges removed.
function hasUnguardedCycle(root: IRNode, lazyDefs: ReadonlyMap<string, IRNode>): boolean {
  const active = new Set<IRNode>();
  const complete = new Set<IRNode>();
  function visit(node: IRNode): boolean {
    if (active.has(node)) return true;
    if (complete.has(node)) return false;
    switch (node.kind) {
      case "object":
      case "array":
      case "tuple":
      case "record":
      case "map":
      case "set":
        return false;
    }
    active.add(node);
    if (visitChildren(node, visit, "decode", lazyDefs)) return true;
    active.delete(node);
    complete.add(node);
    return false;
  }
  return visit(root);
}

export function analyzeSchema(schema: AnySchema, opts: AnalyzeOptions = {}): AnalyzedSchema {
  const { root, lazyDefs, warnings } = normalizeGraph(schema.__ir, opts);
  // Reject zero-step cycles and definitions with no structural exit.
  // An exit is necessary, but arbitrary refinements may still reject every value.
  for (const [id, def] of lazyDefs) {
    const active = new Set([id]);
    if (hasUnguardedCycle(def, lazyDefs) || !canNodeTerminate(def, lazyDefs, active)) {
      throw new SchemaCompileError(
        `Unguarded infinite recursion in lazy schema '${id}' — no finite terminating value exists (wrap recursive reference in .nullable()/.optional()/.array()/s.union())`,
        id,
        "unguarded_recursion",
      );
    }
  }

  // Collision-free sanitized identifiers for lazy definitions (e.g. "a-b" vs "a_b")
  const lazyFnIds = new Map<string, string>();
  const usedSanitized = new Set<string>();
  let collisionSeq = 0;
  for (const id of lazyDefs.keys()) {
    let base = sanitizeLazyId(id);
    while (usedSanitized.has(base)) {
      base = `${sanitizeLazyId(id)}_${++collisionSeq}`;
    }
    usedSanitized.add(base);
    lazyFnIds.set(id, base);
  }

  // Share the exact same IR dep collector as `schemora/runtime` (`extractDeps`)!
  const collected = collectIrDeps(root, lazyDefs);
  const deps: DepEntry[] = collected.deps.map((d) => ({ id: `_d${d.index}`, value: d.value }));
  const depIndex = collected.depMap;

  const regexps: StringPattern[] = [];
  const regexpIndex = new Map<string, number>();
  const isPureIdentity = isNodePureIdentity(root, lazyDefs);
  const isEncodable = isEncodableNode(root);
  walkNodes(
    root,
    (node) => {
      if (node.kind === "string" && node.pattern !== undefined) {
        const re = node.pattern;
        const key = patternKey(re);
        if (!regexpIndex.has(key)) {
          regexpIndex.set(key, regexps.length);
          regexps.push(re);
        }
      }
    },
    lazyDefs,
  );

  return {
    root,
    lazyDefs,
    lazyFnIds,
    regexps,
    regexpIndex,
    deps,
    depIndex,
    isPureIdentity,
    isEncodable,
    warnings,
  };
}
