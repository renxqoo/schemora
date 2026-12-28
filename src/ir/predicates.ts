import type { NumberNode, StringNode } from "./ast.ts";
import {
  matchesNumberConstraints,
  matchesStringConstraints,
  testPattern,
} from "./template-match.ts";

export function acceptsNumber(node: NumberNode, value: unknown): value is number {
  return typeof value === "number" && matchesNumberConstraints(node, value);
}

export function acceptsString(node: StringNode, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!matchesStringConstraints(node, value)) return false;
  if (node.pattern !== undefined && !testPattern(node.pattern, value)) return false;
  return true;
}
