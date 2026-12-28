import type { IRNode, ObjectNode } from "./ast.ts";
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

/** True when projecting an object can exceed `maxProps` via materialized defaults or hidden declared keys. */
export function mayObjectExceedMaxProps(node: ObjectNode): boolean {
  return (
    node.maxProps !== undefined &&
    (node.extraKeys === "passthrough" || node.props.length > node.maxProps)
  );
}

/** True when an object's projected output key count can violate `minProps` or `maxProps` despite valid input key count. */
export function needsProjectedObjectBounds(node: ObjectNode): boolean {
  return (
    (node.extraKeys === "strip" && node.minProps !== undefined && node.minProps > 0) ||
    mayObjectExceedMaxProps(node)
  );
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

/**
 * Sound conservative proof that decoding `node` ALWAYS yields a JS `string` when it succeeds.
 * Returns `false` for `default`/`catch` (which may supply unvalidated values), `custom`, and `lazy`.
 */
export function isGuaranteedStringOutput(node: IRNode): boolean {
  switch (node.kind) {
    case "string":
    case "never":
      return true;
    case "literal":
      return typeof node.value === "string";
    case "enum":
      return node.values.length > 0 && node.values.every((v) => typeof v === "string");
    case "optional":
    case "readonly":
    case "refine":
      return isGuaranteedStringOutput(node.inner);
    case "transform":
      return isGuaranteedStringOutput(node.output);
    case "codec":
      return isGuaranteedStringOutput(node.domain);
    case "union":
    case "xor":
      return node.options.length > 0 && node.options.every(isGuaranteedStringOutput);
    case "conditional":
      return (
        node.thenBranch !== undefined &&
        node.elseBranch !== undefined &&
        isGuaranteedStringOutput(node.thenBranch) &&
        isGuaranteedStringOutput(node.elseBranch)
      );
    case "intersection":
      return isGuaranteedStringOutput(node.left) || isGuaranteedStringOutput(node.right);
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
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "instanceof":
    case "lazy":
    case "custom":
      return false;
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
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

/**
 * True when an `undefined` domain value at an object property or record value enters a codec
 * (rather than short-circuiting at an outer `undefinable`/`undefined` wrapper) and can encode
 * to a defined wire value that must not be silently dropped during JSON stringification.
 */
export function encodesUndefinedValue(
  node: IRNode,
  lazyDefs?: ReadonlyMap<string, IRNode>,
  seen = new Set<IRNode>(),
): boolean {
  if (seen.has(node)) return false;
  switch (node.kind) {
    case "codec":
      return canAcceptUndefined(node.domain, "domain");
    case "optional":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
    case "nullable":
      return encodesUndefinedValue(node.inner, lazyDefs, seen);
    case "transform":
      return encodesUndefinedValue(node.output, lazyDefs, seen);
    case "union":
    case "xor":
      return node.options.some((o) => encodesUndefinedValue(o, lazyDefs, seen));
    case "conditional":
      return (
        (node.thenBranch !== undefined && encodesUndefinedValue(node.thenBranch, lazyDefs, seen)) ||
        (node.elseBranch !== undefined && encodesUndefinedValue(node.elseBranch, lazyDefs, seen))
      );
    case "intersection":
      return (
        encodesUndefinedValue(node.left, lazyDefs, seen) ||
        encodesUndefinedValue(node.right, lazyDefs, seen)
      );
    case "lazy": {
      seen.add(node);
      return encodesUndefinedValue(lazyDefs?.get(node.id) ?? node.getter().__ir, lazyDefs, seen);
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
    case "undefinable":
    case "unknown":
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
    case "custom":
      return false;
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
}
