import type { IRNode } from "../ir/ast.ts";
import { DEFAULT_MAX_DEPTH } from "../ir/depth.ts";
import { encodesUndefinedValue, isEncodableNode, isNodePureIdentity } from "../ir/properties.ts";
import { mergeJsonStrings } from "../runtime/equality.ts";
import { claimRecordKey, escStr, requireJsonText, stringifyJsonWire } from "../runtime/helpers.ts";
import { encodeNode } from "./convert.ts";
import { declaredKeys, eventBranch, eventDispatch } from "./dispatch.ts";
import { refIsNode } from "./is.ts";

function stringifyUndefinedMember(
  node: IRNode,
  depth: number,
  maxDepth: number,
): string | undefined {
  if (depth > maxDepth) {
    throw new RangeError(`Max stringify depth (${maxDepth}) exceeded`);
  }
  switch (node.kind) {
    case "optional":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
    case "nullable":
      return stringifyUndefinedMember(node.inner, depth, maxDepth);
    case "transform":
      return stringifyUndefinedMember(node.output, depth, maxDepth);
    case "lazy":
      return stringifyUndefinedMember(node.getter().__ir, depth + 1, maxDepth);
    case "codec": {
      if (node.stringifyWireDirect !== undefined) {
        return requireJsonText(node.stringifyWireDirect.call(undefined, undefined));
      }
      const domEnc = encodeNode(node.domain, undefined, [], [], depth, maxDepth);
      if (!domEnc.ok) throw new TypeError("Invalid codec domain encoding");
      if (node.builtin === "jsonString") return stringifyJsonWire(domEnc.value);
      const wireVal = node.encode.call(undefined, domEnc.value);
      if (node.builtin === undefined && !refIsNode(node.wire, wireVal, depth, maxDepth)) {
        throw new TypeError(`Invalid wire value for codec ${node.name}`);
      }
      return wireVal === undefined
        ? stringifyUndefinedMember(node.wire, depth, maxDepth)
        : refStringifyNode(node.wire, wireVal, depth, maxDepth);
    }
    case "union":
    case "xor": {
      for (let i = 0; i < node.options.length; i++) {
        const branch = node.options[i]!;
        if (refIsNode(branch, undefined, depth, maxDepth)) {
          return stringifyUndefinedMember(branch, depth, maxDepth);
        }
      }
      return undefined;
    }
    case "conditional": {
      if (refIsNode(node.condition, undefined, depth, maxDepth)) {
        return node.thenBranch !== undefined
          ? stringifyUndefinedMember(node.thenBranch, depth, maxDepth)
          : undefined;
      }
      return node.elseBranch !== undefined
        ? stringifyUndefinedMember(node.elseBranch, depth, maxDepth)
        : undefined;
    }
    case "intersection": {
      const left = stringifyUndefinedMember(node.left, depth, maxDepth);
      const right = stringifyUndefinedMember(node.right, depth, maxDepth);
      if (left === undefined) return right;
      if (right === undefined) return left;
      return mergeJsonStrings(left, right);
    }
    default:
      return undefined;
  }
}

function stringifyMember(
  schema: IRNode,
  value: unknown,
  depth: number,
  maxDepth: number,
): string | undefined {
  if (value !== undefined) return refStringifyNode(schema, value, depth, maxDepth);
  if (!encodesUndefinedValue(schema)) return undefined;
  return stringifyUndefinedMember(schema, depth, maxDepth);
}

// Reference `stringify` (serializes a valid Domain value to JSON Wire string).
export function refStringifyNode(
  node: IRNode,
  value: unknown,
  depth = 0,
  maxDepth = DEFAULT_MAX_DEPTH,
): string {
  if (depth > maxDepth) {
    throw new RangeError(`Max stringify depth (${maxDepth}) exceeded`);
  }
  switch (node.kind) {
    case "string":
      return escStr(value as string);
    case "number": {
      const n = value as number;
      if (!Number.isFinite(n)) return "null";
      return String(n);
    }
    case "boolean":
      return value ? "true" : "false";
    case "null":
    case "undefined":
      return "null";
    case "bigint":
      throw new TypeError("Cannot JSON-stringify bare bigint without a codec (use bigintString)");
    case "date":
      return '"' + (value as Date).toISOString() + '"';
    case "blob":
      throw new TypeError("Cannot JSON-stringify File/Blob without a codec");
    case "uint8array":
      throw new TypeError("Cannot JSON-stringify bare Uint8Array without a codec");
    case "symbol":
      return "null";
    case "unknown":
    case "custom":
    case "map":
    case "set":
    case "instanceof":
      return JSON.stringify(value) ?? "null";
    case "never":
      throw new TypeError("Cannot stringify never");
    case "literal":
      if (typeof node.value === "string") return escStr(node.value);
      if (typeof node.value === "bigint") {
        throw new TypeError("Cannot JSON-stringify bigint literal");
      }
      return JSON.stringify(node.value);
    case "enum":
      return JSON.stringify(value);
    case "optional":
    case "default":
    case "catch":
    case "readonly":
    case "refine":
      return refStringifyNode(node.inner, value, depth, maxDepth);
    case "nullable":
      return value === null ? "null" : refStringifyNode(node.inner, value, depth, maxDepth);
    case "undefinable":
      return value === undefined ? "null" : refStringifyNode(node.inner, value, depth, maxDepth);
    case "object": {
      const obj = value as Record<string, unknown>;
      let out = "{";
      let first = true;
      for (let i = 0; i < node.props.length; i++) {
        const prop = node.props[i]!;
        if (!Object.hasOwn(obj, prop.key)) continue;
        const propJson = stringifyMember(prop.schema, obj[prop.key], depth, maxDepth);
        if (propJson === undefined) continue;
        if (!first) out += ",";
        first = false;
        out += escStr(prop.key) + ":" + propJson;
      }
      if (node.extraKeys === "passthrough") {
        const known = declaredKeys(node);
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          if (known.has(k)) continue;
          const v = obj[k];
          if (v === undefined) continue;
          if (!first) out += ",";
          first = false;
          out += escStr(k) + ":" + (JSON.stringify(v) ?? "null");
        }
      }
      return out + "}";
    }
    case "array": {
      const arr = value as readonly unknown[];
      if (arr.length === 0) return "[]";
      let out = "[" + refStringifyNode(node.item, arr[0], depth, maxDepth);
      for (let i = 1; i < arr.length; i++) {
        out += "," + refStringifyNode(node.item, arr[i], depth, maxDepth);
      }
      return out + "]";
    }
    case "tuple": {
      const arr = value as readonly unknown[];
      if (arr.length === 0) return "[]";
      let out = "[";
      for (let i = 0; i < node.items.length; i++) {
        if (i > 0) out += ",";
        out += refStringifyNode(node.items[i]!, arr[i], depth, maxDepth);
      }
      if (node.rest !== undefined) {
        for (let i = node.items.length; i < arr.length; i++) {
          if (i > 0) out += ",";
          out += refStringifyNode(node.rest, arr[i], depth, maxDepth);
        }
      }
      return out + "]";
    }
    case "record": {
      const obj = value as Record<string, unknown>;
      const seen =
        !isNodePureIdentity(node.key, undefined, "encode") && isEncodableNode(node.key)
          ? new Set<string>()
          : undefined;
      let out = "{";
      let first = true;
      for (const k of Object.keys(obj)) {
        let key = k;
        if (seen) {
          const encoded = encodeNode(node.key, k, [], [], depth, maxDepth);
          key = claimRecordKey(seen, encoded.ok ? encoded.value : undefined);
        }
        const valJson = stringifyMember(node.value, obj[k], depth, maxDepth);
        if (valJson === undefined) continue;
        if (!first) out += ",";
        first = false;
        out += escStr(key) + ":" + valJson;
      }
      return out + "}";
    }
    case "union":
    case "xor": {
      const disc = node.kind === "union" ? eventDispatch(node) : null;
      if (disc) {
        const branch = eventBranch(disc, value);
        if (!branch) throw new TypeError("Invalid union discriminator");
        return refStringifyNode(branch, value, depth, maxDepth);
      }
      for (let i = 0; i < node.options.length; i++) {
        const branch = node.options[i]!;
        if (refIsNode(branch, value, depth, maxDepth)) {
          return refStringifyNode(branch, value, depth, maxDepth);
        }
      }
      throw new RangeError("No union branch matches within the stringify depth limit");
    }
    case "conditional": {
      if (refIsNode(node.condition, value, depth, maxDepth)) {
        return node.thenBranch !== undefined
          ? refStringifyNode(node.thenBranch, value, depth, maxDepth)
          : (JSON.stringify(value) ?? "null");
      }
      return node.elseBranch !== undefined
        ? refStringifyNode(node.elseBranch, value, depth, maxDepth)
        : (JSON.stringify(value) ?? "null");
    }
    case "transform":
      return refStringifyNode(node.output, value, depth, maxDepth);
    case "intersection": {
      if (!isEncodableNode(node)) {
        return mergeJsonStrings(
          refStringifyNode(node.left, value, depth, maxDepth),
          refStringifyNode(node.right, value, depth, maxDepth),
        );
      }
      const enc = encodeNode(node, value, [], [], depth, maxDepth);
      if (!enc.ok) throw new TypeError("Invalid intersection encoding");
      return JSON.stringify(enc.value) ?? "null";
    }
    case "codec": {
      if (node.stringifyWireDirect !== undefined) {
        return requireJsonText(node.stringifyWireDirect.call(undefined, value));
      }
      const domEnc = encodeNode(node.domain, value, [], [], depth, maxDepth);
      if (!domEnc.ok) throw new TypeError("Invalid codec domain encoding");
      if (node.builtin === "jsonString") return stringifyJsonWire(domEnc.value);
      const wireVal = node.encode.call(undefined, domEnc.value);
      if (node.builtin === undefined && !refIsNode(node.wire, wireVal, depth, maxDepth)) {
        throw new TypeError(`Invalid wire value for codec ${node.name}`);
      }
      return refStringifyNode(node.wire, wireVal, depth, maxDepth);
    }
    case "lazy":
      return refStringifyNode(node.getter().__ir, value, depth + 1, maxDepth);
    default: {
      const _: never = node;
      void _;
      throw new TypeError("Unsupported IR node");
    }
  }
}
