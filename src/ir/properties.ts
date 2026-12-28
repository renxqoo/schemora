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

const GUARANTEED_STRING_CACHE = new WeakMap<IRNode, boolean>();
const CAN_ACCEPT_UNDEF_WIRE = new WeakMap<IRNode, boolean>();
const CAN_ACCEPT_UNDEF_DOMAIN = new WeakMap<IRNode, boolean>();

/**
 * Sound conservative proof that decoding `node` ALWAYS yields a JS `string` when it succeeds.
 * Returns `false` for `default`/`catch` (which may supply unvalidated values), `custom`, and `lazy`.
 */
export function isGuaranteedStringOutput(node: IRNode): boolean {
  const cached = GUARANTEED_STRING_CACHE.get(node);
  if (cached !== undefined) return cached;
  let result: boolean;
  switch (node.kind) {
    case "string":
    case "never":
      result = true;
      break;
    case "literal":
      result = typeof node.value === "string";
      break;
    case "enum":
      result = node.values.length > 0 && node.values.every((v) => typeof v === "string");
      break;
    case "optional":
    case "readonly":
    case "refine":
      result = isGuaranteedStringOutput(node.inner);
      break;
    case "transform":
      result = isGuaranteedStringOutput(node.output);
      break;
    case "codec":
      result = isGuaranteedStringOutput(node.domain);
      break;
    case "union":
    case "xor":
      result = node.options.length > 0 && node.options.every(isGuaranteedStringOutput);
      break;
    case "conditional":
      result =
        node.thenBranch !== undefined &&
        node.elseBranch !== undefined &&
        isGuaranteedStringOutput(node.thenBranch) &&
        isGuaranteedStringOutput(node.elseBranch);
      break;
    case "intersection":
      result = isGuaranteedStringOutput(node.left) || isGuaranteedStringOutput(node.right);
      break;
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
      result = false;
      break;
    default: {
      const _: never = node;
      void _;
      result = false;
      break;
    }
  }
  GUARANTEED_STRING_CACHE.set(node, result);
  return result;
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
  const cache = side === "wire" ? CAN_ACCEPT_UNDEF_WIRE : CAN_ACCEPT_UNDEF_DOMAIN;
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  let result: boolean;
  switch (node.kind) {
    case "undefined":
    case "undefinable":
    case "unknown":
    case "lazy":
    case "custom":
      result = true;
      break;
    case "default":
    case "catch":
      result = side === "wire" ? true : canAcceptUndefined(node.inner, "domain");
      break;
    case "transform":
      result = canAcceptUndefined(side === "wire" ? node.inner : node.output, side);
      break;
    case "union":
    case "xor":
      result = node.options.some((o) => canAcceptUndefined(o, side));
      break;
    case "conditional":
      result =
        node.thenBranch === undefined ||
        node.elseBranch === undefined ||
        canAcceptUndefined(node.thenBranch, side) ||
        canAcceptUndefined(node.elseBranch, side);
      break;
    case "intersection":
      result = canAcceptUndefined(node.left, side) && canAcceptUndefined(node.right, side);
      break;
    case "optional":
    case "nullable":
    case "readonly":
    case "refine":
      result = canAcceptUndefined(node.inner, side);
      break;
    case "codec":
      result =
        side === "wire"
          ? canAcceptUndefined(node.wire, "wire")
          : canAcceptUndefined(node.domain, "domain");
      break;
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
      result = false;
      break;
    default: {
      const _: never = node;
      void _;
      result = false;
      break;
    }
  }
  cache.set(node, result);
  return result;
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
  seen.add(node);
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
