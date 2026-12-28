import type { IRNode } from "./ast.ts";
import { walkNodes } from "./traverse.ts";

export function isEncodableNode(node: IRNode, lazyDefs?: ReadonlyMap<string, IRNode>): boolean {
  return !walkNodes(node, (n) => n.kind === "transform", lazyDefs, "encode");
}

export function isNodePureIdentity(
  node: IRNode,
  lazyDefs: ReadonlyMap<string, IRNode> | undefined,
  mode: "decode" | "encode" = "decode",
): boolean {
  return !walkNodes(
    node,
    (n) =>
      n.kind === "transform" ||
      n.kind === "codec" ||
      n.kind === "intersection" ||
      // Containers project keys, fill holes or normalize prototypes. A guard
      // cannot stand in for conversion, even for identity children.
      n.kind === "object" ||
      n.kind === "record" ||
      n.kind === "array" ||
      n.kind === "tuple" ||
      n.kind === "map" ||
      n.kind === "set" ||
      (mode === "decode" && (n.kind === "default" || n.kind === "catch")),
    lazyDefs,
    mode,
  );
}

export function hasPropertyDefault(node: IRNode): boolean {
  while (node.kind === "readonly" || node.kind === "refine" || node.kind === "transform") {
    node = node.inner;
  }
  return node.kind === "default";
}

/** Wrapping a required field must not hide the message attached to its value. */
export function fieldMessage(node: IRNode): string | undefined {
  while (node.message === undefined) {
    switch (node.kind) {
      case "nullable":
      case "undefinable":
      case "optional":
      case "default":
      case "catch":
      case "readonly":
      case "refine":
      case "transform":
        node = node.inner;
        break;
      default:
        return;
    }
  }
  return node.message;
}

// Plain-object shortcuts may only read names absent from Object.prototype.
const OBJECT_PROTO_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype));

export function isSafePlainKey(key: string): boolean {
  return !OBJECT_PROTO_KEYS.has(key);
}

export function isUnconstrainedString(node: IRNode): boolean {
  return (
    node.kind === "string" &&
    node.min === undefined &&
    node.max === undefined &&
    node.pattern === undefined &&
    node.format === undefined &&
    node.startsWith === undefined &&
    node.endsWith === undefined &&
    node.includes === undefined
  );
}

export function canReturnSameRef(node: IRNode): boolean {
  switch (node.kind) {
    case "object":
      return node.extraKeys === "passthrough";
    case "record":
    case "tuple":
    case "map":
    case "set":
      return false;
    case "optional":
    case "readonly":
    case "refine":
      return canReturnSameRef(node.inner);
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
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "array":
    case "instanceof":
    case "union":
    case "xor":
    case "conditional":
    case "intersection":
    case "codec":
    case "transform":
    case "lazy":
    case "custom":
      return true;
    default: {
      const _: never = node;
      void _;
      return true;
    }
  }
}

export function canAcceptUndefined(node: IRNode, side: "wire" | "domain" = "wire"): boolean {
  switch (node.kind) {
    case "undefined":
    case "undefinable":
    case "unknown":
    case "lazy":
    case "custom":
      return true;
    case "default":
    case "catch":
      return side === "wire" ? true : canAcceptUndefined(node.inner, "domain");
    case "transform":
      return canAcceptUndefined(side === "wire" ? node.inner : node.output, side);
    case "union":
    case "xor":
      return node.options.some((o) => canAcceptUndefined(o, side));
    case "conditional":
      return (
        node.thenBranch === undefined ||
        node.elseBranch === undefined ||
        canAcceptUndefined(node.thenBranch, side) ||
        canAcceptUndefined(node.elseBranch, side)
      );
    case "intersection":
      return canAcceptUndefined(node.left, side) && canAcceptUndefined(node.right, side);
    case "optional":
    case "nullable":
    case "readonly":
    case "refine":
      return canAcceptUndefined(node.inner, side);
    case "codec":
      return side === "wire"
        ? canAcceptUndefined(node.wire, "wire")
        : canAcceptUndefined(node.domain, "domain");
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "blob":
    case "uint8array":
    case "symbol":
    case "null":
    case "never":
    case "literal":
    case "enum":
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "instanceof":
      return false;
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
}
