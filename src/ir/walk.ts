import type { BuiltinCodecId, IRNode, LiteralValue, ObjectNode, UnionNode } from "./nodes.ts";

export function isCustomWireBuiltin(b: BuiltinCodecId): boolean {
  return (
    b === "stringBool" ||
    b === "jsonString" ||
    b === "coerceInt" ||
    b === "coerceNumber" ||
    b === "coerceBigInt" ||
    b === "coerceBoolean" ||
    b === "coerceDate" ||
    b === "coerceString"
  );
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

export function isEncodableNode(node: IRNode): boolean {
  return !walkNodes(node, (n) => n.kind === "transform", undefined, "encode");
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

// A dispatch that omits the tagged field is sound only if matching the tag
// is the entire operation on that field.
function discriminatorValues(node: IRNode): readonly LiteralValue[] | null {
  while (node.kind === "optional" || node.kind === "readonly") node = node.inner;
  if (node.kind === "literal") return [node.value];
  return node.kind === "enum" ? node.values : null;
}

export function hasPropertyDefault(node: IRNode): boolean {
  while (node.kind === "readonly" || node.kind === "refine" || node.kind === "transform") {
    node = node.inner;
  }
  return node.kind === "default";
}

export function objectBranch(node: IRNode): ObjectNode | undefined {
  while (node.kind === "optional" || node.kind === "readonly") node = node.inner;
  return node.kind === "object" ? node : undefined;
}

export interface Discriminator {
  readonly kind: "discriminated";
  readonly key: string;
  readonly cases: readonly { readonly value: LiteralValue; readonly branchIndex: number }[];
}

// Required, non-converting tags with disjoint values are the only fields
// that can both choose a branch and stand in for validating that field.
export function findDiscriminator(
  entries: readonly { readonly node: ObjectNode; readonly branchIndex: number }[],
  usedKeys?: ReadonlySet<string>,
  preferred?: string,
): Discriminator | undefined {
  if (entries.length < 2) return;
  candidates: for (const prop of entries[0]!.node.props) {
    const key = prop.key;
    if (prop.optional || usedKeys?.has(key) || (preferred !== undefined && preferred !== key))
      continue;
    const seen = new Set<LiteralValue>();
    const cases: { value: LiteralValue; branchIndex: number }[] = [];
    for (const { node, branchIndex } of entries) {
      const field = node.props.find((p) => p.key === key);
      if (!field || field.optional) continue candidates;
      const tags = discriminatorValues(field.schema);
      if (!tags?.length) continue candidates;
      for (const value of tags) {
        if (seen.has(value) || (typeof value === "number" && Number.isNaN(value)))
          continue candidates;
        seen.add(value);
        cases.push({ value, branchIndex });
      }
    }
    return { kind: "discriminated", key, cases };
  }
}

export function unionDiscriminator(union: UnionNode): Discriminator | undefined {
  const entries = [];
  for (const [branchIndex, option] of union.options.entries()) {
    const node = objectBranch(option);
    if (!node) return;
    entries.push({ node, branchIndex });
  }
  return findDiscriminator(entries, undefined, union.discriminator);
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

export function visitChildren(
  node: IRNode,
  visit: (child: IRNode) => boolean,
  mode: "decode" | "encode" | "dependencies",
  lazyDefs?: ReadonlyMap<string, IRNode>,
): boolean {
  switch (node.kind) {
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
      if (
        mode === "dependencies" &&
        node.builtin !== undefined &&
        isCustomWireBuiltin(node.builtin)
      )
        return visit(node.domain);
      return visit(node.wire) || visit(node.domain);
    case "lazy":
      return visit(lazyDefs?.get(node.id) ?? node.getter().__ir);
    default:
      return false;
  }
}
export const DEFAULT_MAX_DEPTH = 128;
// Bound nested work as well as recursion. For example six containers per
// recursive link can exhaust a cold JS stack long before link 128.
const frameBudget = 384;
const limits = new WeakMap<IRNode, number>();
export function depthLimit(root: IRNode, requested = DEFAULT_MAX_DEPTH): number {
  if (!Number.isSafeInteger(requested) || requested < 1)
    throw new RangeError("maxDepth must be a positive safe integer");
  let limit = limits.get(root);
  if (limit === undefined) {
    const pending = new Set([root]);
    const spans = new Map<IRNode, number>();
    function span(node: IRNode, level: number): number {
      if (node.kind === "lazy") {
        pending.add(node.getter().__ir);
        return 0;
      }
      const known = spans.get(node);
      // A shared suffix can be reached through a longer prefix on a later visit.
      if (level - 1 + (known ?? 1) > frameBudget)
        throw new RangeError("Schema nesting exceeds the structural depth budget");
      if (known !== undefined) return known;
      let longest = 0;
      visitChildren(
        node,
        (child) => {
          longest = Math.max(longest, span(child, level + 1));
          return false;
        },
        "decode",
      );
      spans.set(node, 1 + longest);
      return 1 + longest;
    }
    let longest = 1;
    for (const node of pending) longest = Math.max(longest, span(node, 1));
    limit = Math.max(1, Math.floor(frameBudget / longest));
    limits.set(root, limit);
  }
  return Math.min(requested, limit);
}

// Plain-object shortcuts may only read names absent from Object.prototype.
const OBJECT_PROTO_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype));

export function isSafePlainKey(key: string): boolean {
  return !OBJECT_PROTO_KEYS.has(key);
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
    default:
      return true;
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
    default:
      return false;
  }
}
