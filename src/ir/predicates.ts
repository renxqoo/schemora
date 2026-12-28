import type { NumberNode, StringNode } from "./ast.ts";
import { FORMAT_PATTERNS } from "./format-patterns.ts";
import { checkFormatExtra } from "./formats.ts";
import { checkMultipleOf } from "./numbers.ts";

export function matchesNumberConstraints(node: NumberNode, value: number): boolean {
  if (Number.isNaN(value)) return false;
  if (node.finite && !Number.isFinite(value)) return false;
  if (node.safeInt ? !Number.isSafeInteger(value) : node.int && !Number.isInteger(value))
    return false;
  if (node.min !== undefined && value < node.min) return false;
  if (node.max !== undefined && value > node.max) return false;
  if (node.exclusiveMin !== undefined && value <= node.exclusiveMin) return false;
  if (node.exclusiveMax !== undefined && value >= node.exclusiveMax) return false;
  return node.multipleOf === undefined || checkMultipleOf(value, node.multipleOf);
}

export function matchesStringConstraints(
  node: Omit<StringNode, "pattern">,
  value: string,
): boolean {
  if (node.min !== undefined && value.length < node.min) return false;
  if (node.max !== undefined && value.length > node.max) return false;
  if (node.startsWith !== undefined && !value.startsWith(node.startsWith)) return false;
  if (node.endsWith !== undefined && !value.endsWith(node.endsWith)) return false;
  if (node.includes !== undefined && !value.includes(node.includes)) return false;
  if (
    node.format !== undefined &&
    (!FORMAT_PATTERNS[node.format].test(value) || !checkFormatExtra(node.format, value))
  ) {
    return false;
  }
  return true;
}

export function acceptsNumber(node: NumberNode, value: unknown): value is number {
  return typeof value === "number" && matchesNumberConstraints(node, value);
}
