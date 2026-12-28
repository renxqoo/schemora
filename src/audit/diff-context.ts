import type { IRNode } from "../ir/ast.ts";
import { patternKey } from "../ir/template-match.ts";
import type { SchemaChange } from "./types.ts";

export interface DiffContext {
  readonly branchKey: (node: IRNode) => number;
  readonly unchanged: Set<string>;
  readonly nodeIds: Map<IRNode, number>;
  readonly observe: "none" | "structure" | "value" | "uniqueRows";
  readonly routed: boolean;
  readonly activePairs: Set<string>;
}

export type DiffNodesFn = (
  rawBefore: IRNode,
  rawAfter: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent?: boolean,
) => void;

// Candidate matching ignores field order. Always compare the matched pair
// recursively. Intern child keys to keep shared graphs compact.
export function createBranchKey(): (node: IRNode) => number {
  const seen = new Map<IRNode, number>();
  const shapes = new Map<string, number>();

  function key(node: IRNode): number {
    const cached = seen.get(node);
    if (cached !== undefined) return cached;
    const shape = describe(node);
    const id = shapes.get(shape) ?? shapes.size;
    shapes.set(shape, id);
    seen.set(node, id);
    return id;
  }

  function describe(node: IRNode): string {
    switch (node.kind) {
      case "literal":
        return `lit:${typeof node.value}:${String(node.value)}`;
      case "enum":
        return `enum:[${JSON.stringify(node.values.map((x) => [typeof x, String(x)]).sort())}]`;
      case "string":
        return `str:${node.format ?? ""}:${node.pattern ? patternKey(node.pattern) : ""}:${node.min ?? ""}:${node.max ?? ""}`;
      case "number":
        return `num:${node.int ? "i" : "f"}:${node.safeInt ? "s" : ""}:${node.finite ? "F" : ""}:${node.min ?? ""}:${node.max ?? ""}`;
      case "object": {
        const sortedProps = [...node.props].sort((x, y) =>
          x.key < y.key ? -1 : x.key > y.key ? 1 : 0,
        );
        const parts = sortedProps.map((p) => JSON.stringify([p.key, p.optional, key(p.schema)]));
        return `obj:{${parts.join(",")}}`;
      }
      case "array":
        return `arr:[${key(node.item)}]`;
      case "tuple":
        return `tup:[${node.items.map((it) => key(it)).join(",")}|${node.rest ? key(node.rest) : ""}]`;
      case "record":
        return `rec${node.plainObject ? ":plain" : ""}:<${key(node.key)},${key(node.value)}>`;
      case "map":
        return `map:<${key(node.key)},${key(node.value)}>`;
      case "set":
        return `set:<${key(node.item)}>`;
      case "nullable":
      case "undefinable":
      case "optional":
      case "readonly":
      case "default":
      case "catch":
        return `${node.kind}(${key(node.inner)})`;
      case "codec":
        return `codec:${node.name}(${key(node.wire)}->${key(node.domain)})`;
      case "instanceof":
        return `inst:${node.name}`;
      case "blob":
        return `blob:${node.file ? "file" : "blob"}`;
      case "uint8array":
        return "uint8array";
      case "custom":
        return `custom:${node.name}`;
      case "lazy":
        return `lazy:${node.id}`;
      default:
        return node.kind;
    }
  }

  return key;
}

export function getNodeId(ctx: DiffContext, node: IRNode): number {
  let id = ctx.nodeIds.get(node);
  if (id === undefined) {
    id = ctx.nodeIds.size;
    ctx.nodeIds.set(node, id);
  }
  return id;
}

// Checks that admit additional inputs leave previous successes unchanged.
// Only operations that can change an old result need an observer. Callbacks
// can inspect key order, whereas deep equality and merging ignore it.
export function observing(ctx: DiffContext, observe: "structure" | "value"): DiffContext {
  return ctx.observe === "value" || ctx.observe === observe ? ctx : { ...ctx, observe };
}

export function projection(change: SchemaChange, observed: boolean): SchemaChange {
  if (!observed || change.severity !== "safe") return change;
  return {
    severity: "breaking",
    path: change.path,
    code: "projection_changed",
    message: `A parent constraint depends on the converted value. ${change.message}`,
  };
}

export function changesMembership(change: SchemaChange): boolean {
  return change.code !== "field_order_changed" && change.code !== "union_priority_changed";
}

// A formerly failing child can now replace a fallback or a later winner.
// Even a change to acceptance alone can then alter an old decoded value.
export function diffRouted(
  before: IRNode,
  after: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
  diffNodes: DiffNodesFn,
): void {
  if (ctx.observe === "none" || ctx.routed) {
    diffNodes(before, after, path, out, ctx);
    return;
  }
  const start = out.length;
  diffNodes(before, after, path, out, { ...ctx, routed: true });
  for (let i = start; i < out.length; i++) {
    const change = out[i]!;
    if (changesMembership(change)) out[i] = projection(change, true);
  }
}
