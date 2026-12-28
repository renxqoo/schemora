import type { IRNode, LiteralValue, ObjectNode, UnionNode } from "./ast.ts";

// A dispatch that omits the tagged field is sound only if matching the tag
// is the entire operation on that field.
export function discriminatorValues(node: IRNode): readonly LiteralValue[] | null {
  while (node.kind === "optional" || node.kind === "readonly") node = node.inner;
  if (node.kind === "literal") return [node.value];
  return node.kind === "enum" ? node.values : null;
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
