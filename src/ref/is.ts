import type { IRNode } from "../ir/ast.ts";
import { DEFAULT_MAX_DEPTH } from "../ir/depth.ts";
import { acceptsNumber } from "../ir/predicates.ts";
import { acceptsString } from "../ir/template-match.ts";
import { hasPropertyDefault } from "../ir/properties.ts";
import { hasUniqueItems } from "../runtime/equality.ts";
import {
  isRealBlob,
  isRealFile,
  isRealMap,
  isRealSet,
  isRealUint8Array,
  readDateTime,
  testPredicate,
} from "../runtime/helpers.ts";
import { matchesMime } from "../runtime/mime.ts";
import { declaredKeys, eventBranch, eventDispatch, testRefinement } from "./dispatch.ts";

// Reference `is` (checks whether `value` conforms to Domain / Output type).
export function refIsNode(
  node: IRNode,
  value: unknown,
  depth = 0,
  maxDepth = DEFAULT_MAX_DEPTH,
): boolean {
  if (depth > maxDepth) return false;
  switch (node.kind) {
    case "string":
      return acceptsString(node, value);
    case "number":
      return acceptsNumber(node, value);
    case "boolean":
      return typeof value === "boolean";
    case "bigint": {
      if (typeof value !== "bigint") return false;
      if (node.min !== undefined && value < node.min) return false;
      if (node.max !== undefined && value > node.max) return false;
      return true;
    }
    case "date": {
      const ms = readDateTime(value);
      if (Number.isNaN(ms)) return false;
      if (node.min !== undefined && ms < node.min) return false;
      if (node.max !== undefined && ms > node.max) return false;
      return true;
    }
    case "blob": {
      const blob = node.file
        ? isRealFile(value)
          ? value
          : null
        : isRealBlob(value)
          ? value
          : null;
      if (blob === null) return false;
      if (node.minSize !== undefined && blob.size < node.minSize) return false;
      if (node.maxSize !== undefined && blob.size > node.maxSize) return false;
      if (node.mime !== undefined && !matchesMime(blob.type, node.mime)) return false;
      return true;
    }
    case "uint8array": {
      if (!isRealUint8Array(value)) return false;
      if (node.min !== undefined && value.byteLength < node.min) return false;
      if (node.max !== undefined && value.byteLength > node.max) return false;
      return true;
    }
    case "symbol":
      return typeof value === "symbol";
    case "null":
      return value === null;
    case "undefined":
      return value === undefined;
    case "unknown":
      return true;
    case "never":
      return false;
    case "literal":
      return value === node.value;
    case "enum": {
      for (let i = 0; i < node.values.length; i++) {
        if (value === node.values[i]) return true;
      }
      return false;
    }
    case "optional":
    case "default":
    case "catch":
    case "readonly":
      return refIsNode(node.inner, value, depth, maxDepth);
    case "nullable":
      return value === null || refIsNode(node.inner, value, depth, maxDepth);
    case "undefinable":
      return value === undefined || refIsNode(node.inner, value, depth, maxDepth);
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const obj = value as Record<string, unknown>;
      const needKeyCount =
        node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined;
      for (let i = 0; i < node.props.length; i++) {
        const prop = node.props[i]!;
        if (Object.hasOwn(obj, prop.key)) {
          if (!refIsNode(prop.schema, obj[prop.key], depth, maxDepth)) return false;
        } else if (!prop.optional || hasPropertyDefault(prop.schema)) {
          return false;
        }
      }
      if (needKeyCount) {
        const keys = Object.keys(obj);
        const keyLen = keys.length;
        if (node.extraKeys === "reject") {
          const declared = declaredKeys(node);
          for (const key of keys) if (!declared.has(key)) return false;
        }
        if (node.minProps !== undefined && keyLen < node.minProps) return false;
        if (node.maxProps !== undefined && keyLen > node.maxProps) return false;
      }
      return true;
    }
    case "array": {
      if (!Array.isArray(value)) return false;
      const arr = value as readonly unknown[];
      if (node.min !== undefined && arr.length < node.min) return false;
      if (node.max !== undefined && arr.length > node.max) return false;
      for (let i = 0; i < arr.length; i++) {
        if (!refIsNode(node.item, arr[i], depth, maxDepth)) return false;
      }
      if (node.unique && !hasUniqueItems(arr)) return false;
      return true;
    }
    case "tuple": {
      if (!Array.isArray(value)) return false;
      const arr = value as readonly unknown[];
      if (node.rest === undefined) {
        if (arr.length !== node.items.length) return false;
      } else if (arr.length < node.items.length) {
        return false;
      }
      for (let i = 0; i < node.items.length; i++) {
        if (!refIsNode(node.items[i]!, arr[i], depth, maxDepth)) return false;
      }
      if (node.rest !== undefined) {
        for (let i = node.items.length; i < arr.length; i++) {
          if (!refIsNode(node.rest, arr[i], depth, maxDepth)) return false;
        }
      }
      return true;
    }
    case "record": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      if (node.plainObject) {
        const proto: unknown = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return false;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (node.minProps !== undefined && keys.length < node.minProps) return false;
      if (node.maxProps !== undefined && keys.length > node.maxProps) return false;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (!refIsNode(node.key, k, depth, maxDepth)) return false;
        if (!refIsNode(node.value, obj[k], depth, maxDepth)) return false;
      }
      return true;
    }
    case "map": {
      if (!isRealMap(value)) return false;
      if (node.min !== undefined && value.size < node.min) return false;
      if (node.max !== undefined && value.size > node.max) return false;
      for (const [k, v] of value.entries()) {
        if (!refIsNode(node.key, k, depth, maxDepth)) return false;
        if (!refIsNode(node.value, v, depth, maxDepth)) return false;
      }
      return true;
    }
    case "set": {
      if (!isRealSet(value)) return false;
      if (node.min !== undefined && value.size < node.min) return false;
      if (node.max !== undefined && value.size > node.max) return false;
      for (const item of value.values()) {
        if (!refIsNode(node.item, item, depth, maxDepth)) return false;
      }
      return true;
    }
    case "instanceof":
      return value instanceof node.ctor;
    case "union": {
      const disc = eventDispatch(node);
      if (disc) {
        const branch = eventBranch(disc, value);
        return branch !== undefined && refIsNode(branch, value, depth, maxDepth);
      }
      for (let i = 0; i < node.options.length; i++) {
        if (refIsNode(node.options[i]!, value, depth, maxDepth)) return true;
      }
      return false;
    }
    case "xor": {
      let matched = 0;
      for (let i = 0; i < node.options.length; i++) {
        if (refIsNode(node.options[i]!, value, depth, maxDepth)) {
          if (++matched > 1) return false;
        }
      }
      return matched === 1;
    }
    case "conditional": {
      if (refIsNode(node.condition, value, depth, maxDepth)) {
        return node.thenBranch === undefined
          ? true
          : refIsNode(node.thenBranch, value, depth, maxDepth);
      }
      return node.elseBranch === undefined
        ? true
        : refIsNode(node.elseBranch, value, depth, maxDepth);
    }
    case "intersection":
      return (
        refIsNode(node.left, value, depth, maxDepth) &&
        refIsNode(node.right, value, depth, maxDepth)
      );
    case "refine": {
      if (!refIsNode(node.inner, value, depth, maxDepth)) return false;
      return testRefinement(node.check, value, depth, maxDepth);
    }
    case "codec":
      return refIsNode(node.domain, value, depth, maxDepth);
    case "transform":
      return refIsNode(node.output, value, depth, maxDepth);
    case "lazy":
      return refIsNode(node.getter().__ir, value, depth + 1, maxDepth);
    case "custom":
      return testPredicate(node.predicate, value);
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
}
