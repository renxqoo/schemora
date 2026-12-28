import type { Issue, PathSegment } from "../core/result.ts";
import type { CheckFn, IRNode, ObjectNode, UnionNode } from "../ir/ast.ts";
import { unionDiscriminator } from "../ir/discriminator.ts";
import { describeType, testPredicate } from "../runtime/helpers.ts";

export function testRefinement(
  check: CheckFn,
  value: unknown,
  depth: number,
  maxDepth: number,
): boolean {
  return testPredicate(check.fn, value, check.usesDepth ? maxDepth - depth : undefined);
}

const knownKeys = new WeakMap<ObjectNode, ReadonlySet<string>>();

export function declaredKeys(node: ObjectNode): ReadonlySet<string> {
  let keys = knownKeys.get(node);
  if (!keys) {
    keys = new Set(node.props.map((p) => p.key));
    knownKeys.set(node, keys);
  }
  return keys;
}

export interface Dispatch {
  readonly key: string;
  readonly cases: ReadonlyMap<unknown, IRNode>;
  readonly expected: string;
}

// Cache decisions about the immutable schema only. Read every input afresh.
const dispatches = new WeakMap<UnionNode, Dispatch | null>();

export function eventDispatch(node: UnionNode): Dispatch | null {
  const cached = dispatches.get(node);
  if (cached !== undefined) return cached;
  const plan = unionDiscriminator(node);
  const dispatch = plan
    ? {
        key: plan.key,
        cases: new Map(plan.cases.map((c) => [c.value, node.options[c.branchIndex]!])),
        expected: plan.cases.map((c) => String(c.value)).join(" | "),
      }
    : null;
  dispatches.set(node, dispatch);
  return dispatch;
}

export function eventBranch(
  disc: Dispatch,
  value: unknown,
  path?: PathSegment[],
  issues?: Issue[],
): IRNode | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (path) issues?.push({ path: [...path], code: "invalid_union" });
    return undefined;
  }
  if (!Object.hasOwn(value, disc.key)) {
    if (path) issues?.push({ path: [...path, disc.key], code: "missing_key", expected: disc.key });
    return undefined;
  }
  const tag = (value as Record<string, unknown>)[disc.key];
  const branch = disc.cases.get(tag);
  if (!branch && path) {
    issues?.push({
      path: [...path, disc.key],
      code: "invalid_enum",
      expected: disc.expected,
      received: describeType(tag),
    });
  }
  return branch;
}

export function selectBestUnionIssues(
  branchIssueLists: readonly (readonly Issue[])[],
  path: readonly PathSegment[],
): readonly Issue[] {
  let best: readonly Issue[] | undefined;
  let bestMaxDepth = -1;
  for (let i = 0; i < branchIssueLists.length; i++) {
    const cur = branchIssueLists[i]!;
    let curMaxDepth = 0;
    for (let j = 0; j < cur.length; j++) {
      if (cur[j]!.path.length > curMaxDepth) curMaxDepth = cur[j]!.path.length;
    }
    if (
      best === undefined ||
      curMaxDepth > bestMaxDepth ||
      (curMaxDepth === bestMaxDepth && cur.length < best.length)
    ) {
      best = cur;
      bestMaxDepth = curMaxDepth;
    }
  }
  if (best !== undefined && best.length > 0 && bestMaxDepth > path.length) {
    return best;
  }
  return [{ path: [...path], code: "invalid_union" }];
}

export function checkSize(
  size: number,
  min: number | undefined,
  max: number | undefined,
  path: PathSegment[],
  issues: Issue[],
  unit = " items",
): boolean {
  const start = issues.length;
  if (min !== undefined && size < min) {
    issues.push({ path: [...path], code: "too_small", expected: `>= ${min}${unit}` });
  }
  if (max !== undefined && size > max) {
    issues.push({ path: [...path], code: "too_big", expected: `<= ${max}${unit}` });
  }
  return issues.length === start;
}

export function applyNodeMessage(
  issues: Issue[],
  startLen: number,
  pathLen: number,
  msg: string | undefined,
): void {
  if (msg === undefined) return;
  for (let i = startLen; i < issues.length; i++) {
    const iss = issues[i]!;
    if (iss.path.length === pathLen && iss.message === undefined) {
      issues[i] = { ...iss, message: msg };
    }
  }
}
