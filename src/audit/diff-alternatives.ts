import { classifyRootTags } from "../compiler/mid/decision-tree.ts";
import type { IRNode } from "../ir/ast.ts";
import { findDiscriminator, objectBranch } from "../ir/discriminator.ts";
import { isNodePureIdentity } from "../ir/properties.ts";
import {
  changesMembership,
  diffRouted,
  projection,
  type DiffContext,
  type DiffNodesFn,
} from "./diff-context.ts";
import type { SchemaChange } from "./types.ts";

// Nested unions try alternatives in the same order as the flattened list.
// A repeated branch cannot win after its first attempt failed.
export function alternatives(node: IRNode, paths?: string[]): IRNode[] {
  const seen = new Set<IRNode>();
  const options: IRNode[] = [];
  function visit(n: IRNode, suffix: string): void {
    if (seen.has(n)) return;
    seen.add(n);
    if (n.kind === "union") {
      n.options.forEach((option, i) => visit(option, `${suffix}|${i}`));
    } else {
      paths?.push(suffix);
      options.push(n);
    }
  }
  visit(node, "");
  return options;
}

export function overlap(left: IRNode, right: IRNode): boolean {
  const a = objectBranch(left);
  const b = objectBranch(right);
  if (
    a &&
    b &&
    findDiscriminator([
      { node: a, branchIndex: 0 },
      { node: b, branchIndex: 1 },
    ])
  ) {
    return false;
  }
  const l = classifyRootTags(left, "wire");
  const r = classifyRootTags(right, "wire");
  return l.includes("any") || r.includes("any") || l.some((t) => r.includes(t));
}

export function canReplaceWinner(candidate: IRNode, winner: IRNode): boolean {
  return (
    candidate !== winner &&
    overlap(candidate, winner) &&
    !(isNodePureIdentity(candidate, undefined) && isNodePureIdentity(winner, undefined))
  );
}

export function diffAlternatives(
  before: IRNode,
  after: IRNode,
  loc: string,
  out: SchemaChange[],
  ctx: DiffContext,
  diffNodes: DiffNodesFn,
): void {
  const xor = before.kind === "xor" && after.kind === "xor";
  const paths: string[] = [];
  const old = xor ? before.options : alternatives(before, paths);
  const next = xor ? after.options : alternatives(after);

  // Reserve unchanged branches before pairing two changed branches. A
  // signature is only a matching hint. Every pair still gets a full diff.
  const matches = old.map(() => -1);
  const used = new Set<number>();
  function pair(compare: (left: IRNode, right: IRNode) => boolean): void {
    old.forEach((branch, i) => {
      if (matches[i] !== -1) return;
      const j = next.findIndex((other, idx) => !used.has(idx) && compare(branch, other));
      if (j >= 0) {
        matches[i] = j;
        used.add(j);
      }
    });
  }

  pair((a, b) => a === b);
  pair((a, b) => ctx.branchKey(a) === ctx.branchKey(b));
  // A required tag can still identify a branch after its bounds change.
  pair((a, b) => a.kind === "object" && b.kind === "object" && overlap(a, b));
  pair((a, b) => a.kind === b.kind);

  function canPreempt(candidate: IRNode, j: number, end = old.length): boolean {
    return old.some(
      (winner, k) => k < end && matches[k]! > j && canReplaceWinner(candidate, winner),
    );
  }

  let reordered = false;
  old.forEach((branch, i) => {
    const j = matches[i]!;
    if (j < 0) {
      out.push({
        severity: "breaking",
        path: loc,
        code: "removed_union_branch",
        message: `Removed ${after.kind} branch (${branch.kind})`,
      });
      return;
    }
    const candidate = next[j]!;
    const start = out.length;
    if (!xor && !reordered) reordered = canPreempt(candidate, j, i);
    if (branch === candidate) return;
    const routes = !xor && ctx.observe !== "none" && canPreempt(candidate, j);
    const branchPath = xor ? `${loc}|${i}` : loc + paths[i]!;
    if (routes) {
      diffRouted(branch, candidate, branchPath, out, ctx, diffNodes);
    } else {
      diffNodes(branch, candidate, branchPath, out, ctx);
    }
    if (
      xor &&
      start !== out.length &&
      next.some((other, k) => j !== k && overlap(candidate, other))
    ) {
      for (let n = start; n < out.length; n++) {
        const change = out[n]!;
        if (change.severity === "safe" && changesMembership(change)) {
          out[n] = {
            ...change,
            severity: "breaking",
            code: "xor_overlap",
            message: `Widening an XOR branch may cause multiple matches. ${change.message}`,
          };
        }
      }
    }
  });

  next.forEach((candidate, j) => {
    if (used.has(j)) return;
    const conflicts = xor && old.some((winner) => overlap(candidate, winner));
    const routes = !xor && ctx.observe !== "none" && canPreempt(candidate, j);
    out.push(
      projection(
        {
          severity: conflicts ? "breaking" : "safe",
          path: loc,
          code: "added_union_branch",
          message: `Added ${after.kind} branch (${candidate.kind})`,
        },
        routes,
      ),
    );
  });

  if (reordered) {
    out.push(
      projection(
        {
          severity: "safe",
          path: loc,
          code: "union_priority_changed",
          message: "Branch priority may change which conversion runs",
        },
        ctx.observe !== "none",
      ),
    );
  }
}
