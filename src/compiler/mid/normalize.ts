import type { IRNode, LiteralValue, NumberNode } from "../../ir/ast.ts";
import { isUnconstrainedString } from "../../ir/properties.ts";
import { SchemaCompileError, type AnalyzeOptions, type CompileWarning } from "./types.ts";
import { validateNode } from "./validate.ts";

export interface NormalizedGraph {
  readonly root: IRNode;
  readonly lazyDefs: Map<string, IRNode>;
  readonly warnings: CompileWarning[];
}

export function isUnconstrainedFiniteNumber(n: IRNode): n is NumberNode {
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

export function isBranchShadowedBy(earlier: IRNode, later: IRNode): string | null {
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

export function normalizeGraph(input: IRNode, opts: AnalyzeOptions): NormalizedGraph {
  const lazyDefs = new Map<string, IRNode>();
  const lazyGetters = new Map<string, () => { readonly __ir: IRNode }>();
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
    validateNode(node, path, opts, warnings);
    switch (node.kind) {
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
        return node;
      case "optional":
      case "nullable":
      case "undefinable":
      case "default":
      case "catch":
      case "readonly":
      case "refine":
        return {
          ...node,
          inner: normalizeNode(node.inner, path),
        };
      case "object": {
        const props = node.props.map((p) => ({
          ...p,
          schema: normalizeNode(p.schema, path ? `${path}.${p.key}` : p.key),
        }));
        return { ...node, props };
      }
      case "array":
        return {
          ...node,
          item: normalizeNode(node.item, `${path}[]`),
        };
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
      case "record":
        return {
          ...node,
          key: normalizeNode(node.key, `${path}.<key>`),
          value: normalizeNode(node.value, `${path}.<val>`),
        };
      case "map":
        return {
          ...node,
          key: normalizeNode(node.key, `${path}.<mapKey>`),
          value: normalizeNode(node.value, `${path}.<mapVal>`),
        };
      case "set":
        return {
          ...node,
          item: normalizeNode(node.item, `${path}.<setItem>`),
        };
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
        const normalizedOpts = node.options.map((o) => normalizeNode(o, path));
        if (normalizedOpts.length === 0) return { kind: "never" };
        return { ...node, options: normalizedOpts };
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
      default: {
        const _: never = node;
        void _;
        return node;
      }
    }
  }

  return { root: normalizeNode(input, ""), lazyDefs, warnings };
}
