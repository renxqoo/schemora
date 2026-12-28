import type { IRNode, ObjectNode } from "../../ir/ast.ts";
import { canAcceptUndefined, hasPropertyDefault, isSafePlainKey } from "../../ir/properties.ts";

export const REF_FAIL: unique symbol = Symbol("ref_fail");

export type GuardFn = (v: unknown) => boolean;
export type CodecFn = (v: unknown) => unknown;
export type StrFn = (v: unknown) => string;

export const PropKind = {
  REQUIRED: 0,
  OPTIONAL: 1,
  DEFAULT: 2,
  SKIP_KEY: 3,
} as const;

export type PropKindValue = (typeof PropKind)[keyof typeof PropKind];

const userCallbackCache = new WeakMap<IRNode, boolean>();

export function containsUserCallback(node: IRNode): boolean {
  const cached = userCallbackCache.get(node);
  if (cached !== undefined) return cached;
  userCallbackCache.set(node, false);
  const result = computeContainsUserCallback(node);
  userCallbackCache.set(node, result);
  return result;
}

function computeContainsUserCallback(node: IRNode): boolean {
  switch (node.kind) {
    case "refine":
    case "custom":
    case "lazy":
      return true;
    case "codec":
      return (
        node.builtin === undefined ||
        containsUserCallback(node.wire) ||
        containsUserCallback(node.domain)
      );
    case "transform":
      return (
        node.builtin === undefined ||
        containsUserCallback(node.inner) ||
        containsUserCallback(node.output)
      );
    case "default":
    case "catch":
      return node.isFactory || containsUserCallback(node.inner);
    case "optional":
    case "nullable":
    case "undefinable":
    case "readonly":
      return containsUserCallback(node.inner);
    case "object":
      return node.props.some((p) => containsUserCallback(p.schema));
    case "array":
    case "set":
      return containsUserCallback(node.item);
    case "tuple":
      return (
        node.items.some(containsUserCallback) ||
        (node.rest !== undefined && containsUserCallback(node.rest))
      );
    case "record":
    case "map":
      return containsUserCallback(node.key) || containsUserCallback(node.value);
    case "union":
    case "xor":
      return node.options.some(containsUserCallback);
    case "intersection":
      return containsUserCallback(node.left) || containsUserCallback(node.right);
    case "conditional":
      return (
        containsUserCallback(node.condition) ||
        (node.thenBranch !== undefined && containsUserCallback(node.thenBranch)) ||
        (node.elseBranch !== undefined && containsUserCallback(node.elseBranch))
      );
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
      return false;
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
}

export function makeCheckOwnAll(
  ownKeys: readonly string[],
): (o: Record<string, unknown>) => boolean {
  const len = ownKeys.length;
  if (len === 0) return () => true;
  return (o: Record<string, unknown>): boolean => {
    if (Object.getPrototypeOf(o) === null) return true;
    for (let i = 0; i < len; i++) {
      if (!Object.hasOwn(o, ownKeys[i]!)) return false;
    }
    return true;
  };
}

export interface ObjectPropEntry {
  readonly key: string;
  readonly kind: PropKindValue;
  readonly schema: IRNode;
}

export interface ObjectPropPlan {
  readonly entries: readonly ObjectPropEntry[];
  readonly ownKeys: readonly string[];
  readonly hasCallback: boolean;
  readonly allRequired: boolean;
  readonly skipIndex: number;
}

export function planObjectProps(
  node: ObjectNode,
  mode: "is" | "decode" | "encode",
  skipKey?: string,
): ObjectPropPlan | null {
  if (skipKey !== undefined && !isSafePlainKey(skipKey)) return null;
  const side: "wire" | "domain" = mode === "decode" ? "wire" : "domain";
  const props = node.props;
  const entries: ObjectPropEntry[] = new Array<ObjectPropEntry>(props.length);
  const ownKeys: string[] = skipKey !== undefined ? [skipKey] : [];
  let hasCallback = false;
  let allRequired = true;
  let skipIndex = -1;

  for (let i = 0; i < props.length; i++) {
    const p = props[i]!;
    if (p.key === skipKey) {
      skipIndex = i;
      entries[i] = { key: p.key, kind: PropKind.SKIP_KEY, schema: p.schema };
      continue;
    }
    if (!isSafePlainKey(p.key)) return null;
    const defaulted = hasPropertyDefault(p.schema);
    if (mode === "decode" && defaulted) {
      entries[i] = { key: p.key, kind: PropKind.DEFAULT, schema: p.schema };
      allRequired = false;
      if (containsUserCallback(p.schema)) hasCallback = true;
    } else if (!p.optional || defaulted) {
      if (canAcceptUndefined(p.schema, side)) return null;
      entries[i] = { key: p.key, kind: PropKind.REQUIRED, schema: p.schema };
      ownKeys.push(p.key);
      if (containsUserCallback(p.schema)) hasCallback = true;
    } else {
      if (canAcceptUndefined(p.schema, side)) return null;
      entries[i] = { key: p.key, kind: PropKind.OPTIONAL, schema: p.schema };
      allRequired = false;
      if (containsUserCallback(p.schema)) hasCallback = true;
    }
  }

  return { entries, ownKeys, hasCallback, allRequired, skipIndex };
}
