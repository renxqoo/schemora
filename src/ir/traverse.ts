import type { IRNode } from "./ast.ts";
import { isCustomWireBuiltin } from "./builtin-codecs.ts";

export function visitChildren(
  node: IRNode,
  visit: (child: IRNode) => boolean,
  mode: "decode" | "encode" | "dependencies",
  lazyDefs?: ReadonlyMap<string, IRNode>,
): boolean {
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
      return false;
    case "optional":
    case "nullable":
    case "undefinable":
    case "readonly":
    case "default":
    case "catch":
    case "refine":
      return visit(node.inner);
    case "transform":
      return visit(node.inner) || visit(node.output);
    case "object":
      return node.props.some((p) => visit(p.schema));
    case "array":
    case "set":
      return visit(node.item);
    case "tuple":
      return node.items.some(visit) || (node.rest !== undefined && visit(node.rest));
    case "record":
    case "map":
      return visit(node.key) || visit(node.value);
    case "union":
    case "xor":
      return node.options.some(visit);
    case "conditional":
      return (
        (mode !== "encode" && visit(node.condition)) ||
        (node.thenBranch !== undefined && visit(node.thenBranch)) ||
        (node.elseBranch !== undefined && visit(node.elseBranch))
      );
    case "intersection":
      return visit(node.left) || visit(node.right);
    case "codec":
      if (mode === "dependencies" && isCustomWireBuiltin(node.builtin)) return visit(node.domain);
      return visit(node.wire) || visit(node.domain);
    case "lazy":
      return visit(lazyDefs?.get(node.id) ?? node.getter().__ir);
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
}

// Visit each reachable node once. Returning true stops the traversal.
// Encoding tests a condition against the domain without calling its encoder.
export function walkNodes(
  root: IRNode,
  visitor: (node: IRNode) => boolean | void,
  lazyDefs?: ReadonlyMap<string, IRNode>,
  mode: "decode" | "encode" | "dependencies" = "decode",
): boolean {
  const seen = new Set<IRNode>();
  function visit(node: IRNode): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    if (visitor(node) === true) return true;
    return visitChildren(node, visit, mode, lazyDefs);
  }
  return visit(root);
}
