import type { IRNode, ObjectNode, UnionNode } from "../../ir/ast.ts";
import { findDiscriminator, objectBranch, type Discriminator } from "../../ir/discriminator.ts";

export type RootTypeTag =
  "null" | "undefined" | "boolean" | "number" | "bigint" | "string" | "array" | "object" | "any";

export type ObjectDecisionPlan =
  | Discriminator
  | {
      readonly kind: "key-type";
      readonly key: string;
      readonly buckets: readonly { readonly tag: RootTypeTag; readonly plan: ObjectDecisionPlan }[];
    }
  | {
      readonly kind: "linear";
      readonly branchIndices: readonly number[];
    };

export interface UnionDispatchPlan {
  readonly byType: ReadonlyMap<RootTypeTag, readonly number[]>;
  readonly objectPlan?: ObjectDecisionPlan;
  readonly catchAllIndices: readonly number[];
}

function unwrapToSide(node: IRNode, side: "wire" | "domain", depth = 0): IRNode {
  if (depth > 16) return node;
  switch (node.kind) {
    case "refine":
    case "optional":
    case "readonly":
      return unwrapToSide(node.inner, side, depth + 1);
    case "default":
    case "catch":
      // On wire side, default accepts `undefined` and catch accepts ANY input — never unwrap!
      return side === "domain" ? unwrapToSide(node.inner, side, depth + 1) : node;
    case "codec":
      return unwrapToSide(side === "wire" ? node.wire : node.domain, side, depth + 1);
    case "transform":
      return unwrapToSide(side === "wire" ? node.inner : node.output, side, depth + 1);
    case "lazy":
      return unwrapToSide(node.getter().__ir, side, depth + 1);
    default:
      return node;
  }
}

export function classifyRootTags(node: IRNode, side: "wire" | "domain", depth = 0): RootTypeTag[] {
  if (depth > 16) return ["any"];
  const n = unwrapToSide(node, side, depth);
  switch (n.kind) {
    case "null":
      return ["null"];
    case "undefined":
      return ["undefined"];
    case "boolean":
      return ["boolean"];
    case "number":
      return ["number"];
    case "bigint":
      return ["bigint"];
    case "string":
      return ["string"];
    case "array":
    case "tuple":
      return ["array"];
    case "object":
    case "record":
      return ["object"];
    case "literal": {
      const t = typeof n.value;
      if (t === "string" || t === "number" || t === "boolean" || t === "bigint") return [t];
      return ["any"];
    }
    case "enum": {
      const tags = new Set<RootTypeTag>();
      for (const v of n.values) {
        tags.add(typeof v === "string" ? "string" : "number");
      }
      return [...tags];
    }
    case "nullable":
      return [...new Set<RootTypeTag>(["null", ...classifyRootTags(n.inner, side, depth + 1)])];
    case "undefinable":
      return [
        ...new Set<RootTypeTag>(["undefined", ...classifyRootTags(n.inner, side, depth + 1)]),
      ];
    case "default":
      return side === "wire"
        ? [...new Set<RootTypeTag>(["undefined", ...classifyRootTags(n.inner, side, depth + 1)])]
        : classifyRootTags(n.inner, side, depth + 1);
    case "catch":
      return side === "wire" ? ["any"] : classifyRootTags(n.inner, side, depth + 1);
    case "union":
    case "xor": {
      const tags = new Set<RootTypeTag>();
      for (const opt of n.options) {
        for (const t of classifyRootTags(opt, side, depth + 1)) tags.add(t);
      }
      return [...tags];
    }
    case "never":
      return [];
    case "map":
    case "set":
    case "blob":
    case "uint8array":
    case "instanceof":
    case "intersection":
    case "unknown":
    case "custom":
      return ["any"];
    default:
      return ["any"];
  }
}

function buildObjectDecisionPlan(
  entries: readonly { readonly branchIndex: number; readonly node: ObjectNode }[],
  side: "wire" | "domain",
  usedKeys: ReadonlySet<string>,
  depth: number,
  preferred?: string,
): ObjectDecisionPlan {
  if (entries.length <= 1 || depth > 8) {
    return { kind: "linear", branchIndices: entries.map((e) => e.branchIndex) };
  }

  const discriminator = findDiscriminator(entries, usedKeys, preferred);
  if (discriminator) return discriminator;
  const firstProps = entries[0]!.node.props;

  // Strategy 2: Find a key present in all branches with disjoint root types (e.g. { v: string } vs { v: number })
  for (const prop of firstProps) {
    if (prop.optional || usedKeys.has(prop.key)) continue;
    const key = prop.key;
    const bucketMap = new Map<RootTypeTag, { branchIndex: number; node: ObjectNode }[]>();
    let canSplitByType = true;

    for (const entry of entries) {
      const p = entry.node.props.find((x) => x.key === key && !x.optional);
      if (p === undefined) {
        canSplitByType = false;
        break;
      }
      const tags = classifyRootTags(p.schema, side);
      if (tags.length !== 1 || tags[0] === "any") {
        canSplitByType = false;
        break;
      }
      const tag = tags[0]!;
      const arr = bucketMap.get(tag) ?? [];
      arr.push(entry);
      bucketMap.set(tag, arr);
    }

    if (canSplitByType && bucketMap.size >= 2) {
      const nextUsed = new Set(usedKeys);
      nextUsed.add(key);
      const buckets: { tag: RootTypeTag; plan: ObjectDecisionPlan }[] = [];
      for (const [tag, group] of bucketMap) {
        buckets.push({
          tag,
          plan: buildObjectDecisionPlan(group, side, nextUsed, depth + 1),
        });
      }
      return { kind: "key-type", key, buckets };
    }
  }

  // An own, non-enumerable key can be required by one branch and ignored
  // as an extra by another strict branch. Preserve order when tags overlap.
  return { kind: "linear", branchIndices: entries.map((e) => e.branchIndex) };
}

export function synthesizeUnionDispatch(
  union: UnionNode,
  side: "wire" | "domain",
): UnionDispatchPlan {
  const { options } = union;
  const byType = new Map<RootTypeTag, number[]>();
  const catchAllIndices: number[] = [];
  const pureObjectEntries: { branchIndex: number; node: ObjectNode }[] = [];
  let allObjectBranchesArePlainObjects = true;

  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    const tags = classifyRootTags(opt, side);
    if (tags.includes("any")) {
      catchAllIndices.push(i);
      continue;
    }
    for (const tag of tags) {
      const list = byType.get(tag) ?? [];
      list.push(i);
      byType.set(tag, list);
      if (tag === "object") {
        const unwrapped = objectBranch(opt);
        if (unwrapped) {
          pureObjectEntries.push({ branchIndex: i, node: unwrapped });
        } else {
          allObjectBranchesArePlainObjects = false;
        }
      }
    }
  }

  let objectPlan: ObjectDecisionPlan | undefined;
  const objIndices = byType.get("object");
  if (
    objIndices !== undefined &&
    objIndices.length >= 2 &&
    allObjectBranchesArePlainObjects &&
    pureObjectEntries.length === objIndices.length &&
    catchAllIndices.length === 0
  ) {
    objectPlan = buildObjectDecisionPlan(
      pureObjectEntries,
      side,
      new Set(),
      0,
      union.discriminator,
    );
  }

  return {
    byType,
    ...(objectPlan !== undefined ? { objectPlan } : {}),
    catchAllIndices,
  };
}
