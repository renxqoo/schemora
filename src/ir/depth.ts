import type { IRNode } from "./ast.ts";
import { visitChildren } from "./traverse.ts";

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
