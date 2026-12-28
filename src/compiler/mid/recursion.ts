import type { IRNode } from "../../ir/ast.ts";
import { visitChildren } from "../../ir/traverse.ts";

export function canNodeTerminate(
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
      case "literal":
      case "enum":
      case "instanceof":
      case "custom":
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
      default: {
        const _: never = node;
        void _;
        return true;
      }
    }
  }

  return visit(root);
}

// A cycle without a structural descent re-enters the same schema on
// the same value. Check the graph with all container edges removed.
export function hasUnguardedCycle(root: IRNode, lazyDefs: ReadonlyMap<string, IRNode>): boolean {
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
        return false;
      case "optional":
      case "nullable":
      case "undefinable":
      case "readonly":
      case "default":
      case "catch":
      case "refine":
      case "transform":
      case "union":
      case "xor":
      case "conditional":
      case "intersection":
      case "codec":
      case "lazy":
        break;
      default: {
        const _: never = node;
        void _;
        return false;
      }
    }
    active.add(node);
    if (visitChildren(node, visit, "decode", lazyDefs)) return true;
    active.delete(node);
    complete.add(node);
    return false;
  }
  return visit(root);
}
