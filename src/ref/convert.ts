import type { Issue, PathSegment } from "../core/result.ts";
import { FORMAT_PATTERNS } from "../ir/format-patterns.ts";
import { checkFormatExtra } from "../ir/formats.ts";
import type { IRNode, IntersectionNode, UnionNode, XorNode } from "../ir/nodes.ts";
import { checkMultipleOf } from "../ir/numbers.ts";
import { testPattern } from "../ir/template-match.ts";
import {
  canReturnSameRef,
  fieldMessage,
  hasPropertyDefault,
  isNodePureIdentity,
} from "../ir/walk.ts";
import { hasUniqueItems, mergeIntersect } from "../runtime/equality.ts";
import {
  checkRecordKeyCount,
  describeType,
  matchesMime,
  runFactory,
  setSafeProp,
  shareUnchanged,
  testPredicate,
} from "../runtime/helpers.ts";
import {
  applyNodeMessage,
  checkSize,
  declaredKeys,
  eventBranch,
  eventDispatch,
  selectBestUnionIssues,
  testRefinement,
} from "./dispatch.ts";
import { refIsNode } from "./is.ts";

export interface ConvertResult {
  readonly ok: boolean;
  readonly value: unknown;
}

type ConvertFn = (
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
) => ConvertResult;

function convertUnion(
  node: UnionNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
  convert: ConvertFn,
): ConvertResult {
  const disc = eventDispatch(node);
  if (disc) {
    const branch = eventBranch(disc, value, path, issues);
    return branch ? convert(branch, value, path, issues, depth, maxDepth) : { ok: false, value };
  }
  const branchLists: Issue[][] = [];
  for (const option of node.options) {
    const branchIssues: Issue[] = [];
    const r = convert(option, value, path, branchIssues, depth, maxDepth);
    if (r.ok) return r;
    branchLists.push(branchIssues);
  }
  for (const issue of selectBestUnionIssues(branchLists, path)) issues.push(issue);
  return { ok: false, value };
}

function convertXor(
  node: XorNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
  convert: ConvertFn,
): ConvertResult {
  let matched = 0;
  let winner: unknown;
  for (let i = 0; i < node.options.length; i++) {
    const branchIssues: Issue[] = [];
    const r = convert(node.options[i]!, value, path, branchIssues, depth, maxDepth);
    if (r.ok) {
      winner = r.value;
      if (++matched > 1) break;
    }
  }
  if (matched === 1) return { ok: true, value: winner };
  issues.push({
    path: [...path],
    code: "invalid_union",
    message:
      matched === 0
        ? "Input did not match any xor branch"
        : "Input matched multiple xor branches (expected exactly 1)",
  });
  return { ok: false, value };
}

function convertIntersection(
  node: IntersectionNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
  convert: ConvertFn,
): ConvertResult {
  const rLeft = convert(node.left, value, path, issues, depth, maxDepth);
  const rRight = convert(node.right, value, path, issues, depth, maxDepth);
  if (!rLeft.ok || !rRight.ok) return { ok: false, value };
  return mergeIntersect(rLeft.value, rRight.value, path, issues);
}

// Both directions check the input, convert each entry, then check any bounds
// that may have changed through projection, defaults or key collisions.
function convertContainer(
  node: Extract<IRNode, { kind: "array" | "tuple" | "object" | "record" | "map" | "set" }>,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
  mode: "decode" | "encode",
): ConvertResult {
  const convert = mode === "decode" ? decodeNode : encodeNode;
  switch (node.kind) {
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "object",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      const obj = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      let ok = true;

      for (let i = 0; i < node.props.length; i++) {
        const prop = node.props[i]!;
        const present = Object.hasOwn(obj, prop.key);
        const defaulted = hasPropertyDefault(prop.schema);
        if (present || (mode === "decode" && defaulted)) {
          path.push(prop.key);
          const r = convert(
            prop.schema,
            present ? obj[prop.key] : undefined,
            path,
            issues,
            depth,
            maxDepth,
          );
          path.pop();
          if (r.ok) {
            setSafeProp(out, prop.key, r.value);
          } else {
            ok = false;
          }
        } else if (!prop.optional || defaulted) {
          const message = fieldMessage(prop.schema);
          issues.push({
            path: [...path, prop.key],
            code: "missing_key",
            expected: prop.key,
            ...(message !== undefined ? { message } : {}),
          });
          ok = false;
        }
      }

      const needAllKeys =
        node.extraKeys === "reject" ||
        node.extraKeys === "passthrough" ||
        node.minProps !== undefined ||
        node.maxProps !== undefined;
      if (needAllKeys) {
        const allKeys = Object.keys(obj);
        if (!checkSize(allKeys.length, node.minProps, node.maxProps, path, issues, " keys")) {
          ok = false;
        }
        if (node.extraKeys === "reject") {
          const known = declaredKeys(node);
          for (let i = 0; i < allKeys.length; i++) {
            const k = allKeys[i]!;
            if (!known.has(k)) {
              issues.push({ path: [...path, k], code: "unrecognized_key" });
              ok = false;
            }
          }
        } else if (node.extraKeys === "passthrough") {
          const known = declaredKeys(node);
          for (let i = 0; i < allKeys.length; i++) {
            const k = allKeys[i]!;
            if (!known.has(k)) {
              setSafeProp(out, k, obj[k]);
            }
          }
        }
      }
      if (ok && (node.minProps !== undefined || node.maxProps !== undefined)) {
        ok = checkSize(
          Object.keys(out).length,
          node.minProps,
          node.maxProps,
          path,
          issues,
          " keys",
        );
      }
      return { ok, value: ok && node.extraKeys === "passthrough" ? shareUnchanged(obj, out) : out };
    }
    case "array": {
      if (!Array.isArray(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "array",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      const arr = value as readonly unknown[];
      let ok = checkSize(arr.length, node.min, node.max, path, issues);
      const out = new Array<unknown>(arr.length);
      for (let i = 0; i < arr.length; i++) {
        path.push(i);
        const r = convert(node.item, arr[i], path, issues, depth, maxDepth);
        path.pop();
        if (r.ok) {
          out[i] = r.value;
        } else {
          ok = false;
        }
      }
      if (ok && node.unique && !hasUniqueItems(out)) {
        issues.push({ path: [...path], code: "not_unique" });
        ok = false;
      }
      return { ok, value: ok && canReturnSameRef(node.item) ? shareUnchanged(arr, out) : out };
    }
    case "tuple": {
      if (!Array.isArray(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "array",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      const arr = value as readonly unknown[];
      let ok = true;
      if (node.rest === undefined) {
        if (arr.length !== node.items.length) {
          issues.push({
            path: [...path],
            code: arr.length < node.items.length ? "too_small" : "too_big",
            expected: `= ${node.items.length} items`,
          });
          return { ok: false, value };
        }
      } else if (arr.length < node.items.length) {
        issues.push({
          path: [...path],
          code: "too_small",
          expected: `>= ${node.items.length} items`,
        });
        return { ok: false, value };
      }
      const out = new Array<unknown>(arr.length);
      for (let i = 0; i < node.items.length; i++) {
        path.push(i);
        const r = convert(node.items[i]!, arr[i], path, issues, depth, maxDepth);
        path.pop();
        if (r.ok) out[i] = r.value;
        else ok = false;
      }
      if (node.rest !== undefined) {
        for (let i = node.items.length; i < arr.length; i++) {
          path.push(i);
          const r = convert(node.rest, arr[i], path, issues, depth, maxDepth);
          path.pop();
          if (r.ok) out[i] = r.value;
          else ok = false;
        }
      }
      return { ok, value: out };
    }
    case "record": {
      let invalidType = typeof value !== "object" || value === null || Array.isArray(value);
      if (!invalidType && node.plainObject) {
        const proto: unknown = Object.getPrototypeOf(value);
        invalidType = proto !== Object.prototype && proto !== null;
      }
      if (invalidType) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "object",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      let ok = checkSize(keys.length, node.minProps, node.maxProps, path, issues, " keys");
      const out: Record<string, unknown> = {};
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        path.push(k);
        const rk = convert(node.key, k, path, issues, depth, maxDepth);
        const rv = convert(node.value, obj[k], path, issues, depth, maxDepth);
        path.pop();
        if (rk.ok && rv.ok) {
          setSafeProp(out, String(rk.value), rv.value);
        } else {
          ok = false;
        }
      }
      if (ok && !isNodePureIdentity(node.key, undefined, mode)) {
        ok = checkRecordKeyCount(
          keys.length,
          Object.keys(out).length,
          path,
          issues,
          node.minProps,
          node.message,
        );
      }
      return { ok, value: out };
    }
    case "map": {
      if (!(value instanceof Map)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "Map",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      let ok = checkSize(value.size, node.min, node.max, path, issues);
      const out = new Map<unknown, unknown>();
      let idx = 0;
      for (const [k, v] of value.entries()) {
        path.push(idx);
        const rk = convert(node.key, k, path, issues, depth, maxDepth);
        const rv = convert(node.value, v, path, issues, depth, maxDepth);
        path.pop();
        if (rk.ok && rv.ok) out.set(rk.value, rv.value);
        else ok = false;
        idx++;
      }
      if (ok && out.size !== value.size) {
        ok = checkSize(out.size, node.min, undefined, path, issues);
      }
      return { ok, value: out };
    }
    case "set": {
      if (!(value instanceof Set)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "Set",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      let ok = checkSize(value.size, node.min, node.max, path, issues);
      const out = new Set<unknown>();
      let idx = 0;
      for (const item of value.values()) {
        path.push(idx);
        const r = convert(node.item, item, path, issues, depth, maxDepth);
        path.pop();
        if (r.ok) out.add(r.value);
        else ok = false;
        idx++;
      }
      if (ok && out.size !== value.size) {
        ok = checkSize(out.size, node.min, undefined, path, issues);
      }
      return { ok, value: out };
    }
    default: {
      const _: never = node;
      void _;
      return { ok: false, value };
    }
  }
}

// ============================================================================
// Reference `decode` (Wire -> Domain with full path issues + maxDepth guard)
// ============================================================================
export function decodeNode(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): ConvertResult {
  if (node.message === undefined) {
    return decodeNodeInner(node, value, path, issues, depth, maxDepth);
  }
  const startLen = issues.length;
  const res = decodeNodeInner(node, value, path, issues, depth, maxDepth);
  if (!res.ok) applyNodeMessage(issues, startLen, path.length, node.message);
  return res;
}

function decodeNodeInner(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): ConvertResult {
  if (depth > maxDepth) {
    issues.push({ path: [...path], code: "too_big", message: `max depth (${maxDepth}) exceeded` });
    return { ok: false, value };
  }

  switch (node.kind) {
    case "string": {
      if (typeof value !== "string") {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "string",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      let ok = true;
      if (node.min !== undefined && value.length < node.min) {
        issues.push({ path: [...path], code: "too_small", expected: `>= ${node.min} characters` });
        ok = false;
      }
      if (node.max !== undefined && value.length > node.max) {
        issues.push({ path: [...path], code: "too_big", expected: `<= ${node.max} characters` });
        ok = false;
      }
      if (node.startsWith !== undefined && !value.startsWith(node.startsWith)) {
        issues.push({
          path: [...path],
          code: "invalid_string",
          expected: `startsWith(${JSON.stringify(node.startsWith)})`,
        });
        ok = false;
      }
      if (node.endsWith !== undefined && !value.endsWith(node.endsWith)) {
        issues.push({
          path: [...path],
          code: "invalid_string",
          expected: `endsWith(${JSON.stringify(node.endsWith)})`,
        });
        ok = false;
      }
      if (node.includes !== undefined && !value.includes(node.includes)) {
        issues.push({
          path: [...path],
          code: "invalid_string",
          expected: `includes(${JSON.stringify(node.includes)})`,
        });
        ok = false;
      }
      if (
        node.format !== undefined &&
        (!FORMAT_PATTERNS[node.format].test(value) || !checkFormatExtra(node.format, value))
      ) {
        issues.push({ path: [...path], code: "invalid_string", expected: node.format });
        ok = false;
      }
      if (node.pattern !== undefined && !testPattern(node.pattern, value)) {
        issues.push({
          path: [...path],
          code: "invalid_string",
          expected: node.patternName ?? String(node.pattern),
        });
        ok = false;
      }
      return { ok, value };
    }
    case "number": {
      if (typeof value !== "number" || Number.isNaN(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "number",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      let ok = true;
      if (node.finite && !Number.isFinite(value)) {
        issues.push({ path: [...path], code: "invalid_number", expected: "finite" });
        ok = false;
      }
      if (node.safeInt && !Number.isSafeInteger(value)) {
        issues.push({ path: [...path], code: "invalid_number", expected: "safe_integer" });
        ok = false;
      } else if (node.int && !Number.isInteger(value)) {
        issues.push({ path: [...path], code: "invalid_number", expected: "integer" });
        ok = false;
      }
      if (node.min !== undefined && value < node.min) {
        issues.push({ path: [...path], code: "too_small", expected: `>= ${node.min}` });
        ok = false;
      }
      if (node.max !== undefined && value > node.max) {
        issues.push({ path: [...path], code: "too_big", expected: `<= ${node.max}` });
        ok = false;
      }
      if (node.exclusiveMin !== undefined && value <= node.exclusiveMin) {
        issues.push({ path: [...path], code: "too_small", expected: `> ${node.exclusiveMin}` });
        ok = false;
      }
      if (node.exclusiveMax !== undefined && value >= node.exclusiveMax) {
        issues.push({ path: [...path], code: "too_big", expected: `< ${node.exclusiveMax}` });
        ok = false;
      }
      if (node.multipleOf !== undefined && !checkMultipleOf(value, node.multipleOf)) {
        issues.push({
          path: [...path],
          code: "not_multiple_of",
          expected: `multiple of ${node.multipleOf}`,
        });
        ok = false;
      }
      return { ok, value };
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "boolean",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value };
    }
    case "bigint": {
      if (typeof value !== "bigint") {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "bigint",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      let ok = true;
      if (node.min !== undefined && value < node.min) {
        issues.push({ path: [...path], code: "too_small", expected: `>= ${node.min}` });
        ok = false;
      }
      if (node.max !== undefined && value > node.max) {
        issues.push({ path: [...path], code: "too_big", expected: `<= ${node.max}` });
        ok = false;
      }
      return { ok, value };
    }
    case "date": {
      if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "Date",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      const ms = value.getTime();
      let ok = true;
      if (node.min !== undefined && ms < node.min) {
        issues.push({
          path: [...path],
          code: "too_small",
          expected: `>= ${new Date(node.min).toISOString()}`,
        });
        ok = false;
      }
      if (node.max !== undefined && ms > node.max) {
        issues.push({
          path: [...path],
          code: "too_big",
          expected: `<= ${new Date(node.max).toISOString()}`,
        });
        ok = false;
      }
      return { ok, value };
    }
    case "blob": {
      const label = node.file ? "File" : "Blob";
      const validInst = node.file
        ? typeof File === "function" && value instanceof File
        : typeof Blob === "function" && value instanceof Blob;
      if (!validInst) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: label,
          received: describeType(value),
        });
        return { ok: false, value };
      }
      const b = value as Blob;
      let ok = true;
      if (node.minSize !== undefined && b.size < node.minSize) {
        issues.push({ path: [...path], code: "too_small", expected: `>= ${node.minSize} bytes` });
        ok = false;
      }
      if (node.maxSize !== undefined && b.size > node.maxSize) {
        issues.push({ path: [...path], code: "too_big", expected: `<= ${node.maxSize} bytes` });
        ok = false;
      }
      if (node.mime !== undefined && !matchesMime(b.type, node.mime)) {
        issues.push({
          path: [...path],
          code: "custom",
          expected: `mime: ${node.mime.join(", ")}`,
        });
        ok = false;
      }
      return { ok, value };
    }
    case "uint8array": {
      if (!(value instanceof Uint8Array)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "Uint8Array",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      let ok = true;
      if (node.min !== undefined && value.byteLength < node.min) {
        issues.push({ path: [...path], code: "too_small", expected: `>= ${node.min} bytes` });
        ok = false;
      }
      if (node.max !== undefined && value.byteLength > node.max) {
        issues.push({ path: [...path], code: "too_big", expected: `<= ${node.max} bytes` });
        ok = false;
      }
      return { ok, value };
    }
    case "symbol": {
      if (typeof value !== "symbol") {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "symbol",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value };
    }
    case "null": {
      if (value !== null) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "null",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value: null };
    }
    case "undefined": {
      if (value !== undefined) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "undefined",
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value: undefined };
    }
    case "unknown":
      return { ok: true, value };
    case "never": {
      issues.push({
        path: [...path],
        code: "invalid_type",
        expected: "never",
        received: describeType(value),
      });
      return { ok: false, value };
    }
    case "literal": {
      if (value !== node.value) {
        issues.push({
          path: [...path],
          code: "invalid_literal",
          expected: String(node.value),
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value };
    }
    case "enum": {
      for (let i = 0; i < node.values.length; i++) {
        if (value === node.values[i]) return { ok: true, value };
      }
      issues.push({
        path: [...path],
        code: "invalid_enum",
        expected: node.values.join(" | "),
        received: describeType(value),
      });
      return { ok: false, value };
    }
    case "optional":
    case "readonly":
      return decodeNode(node.inner, value, path, issues, depth, maxDepth);
    case "nullable":
      if (value === null) return { ok: true, value: null };
      return decodeNode(node.inner, value, path, issues, depth, maxDepth);
    case "undefinable":
      if (value === undefined) return { ok: true, value: undefined };
      return decodeNode(node.inner, value, path, issues, depth, maxDepth);
    case "default": {
      if (value === undefined) {
        return node.isFactory
          ? runFactory(node.defaultValue as () => unknown, path, issues)
          : { ok: true, value: node.defaultValue };
      }
      return decodeNode(node.inner, value, path, issues, depth, maxDepth);
    }
    case "catch": {
      const scratch: Issue[] = [];
      const r = decodeNode(node.inner, value, path, scratch, depth, maxDepth);
      if (r.ok) return r;
      return node.isFactory
        ? runFactory(node.fallbackValue as () => unknown, path, issues)
        : { ok: true, value: node.fallbackValue };
    }
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
      return convertContainer(node, value, path, issues, depth, maxDepth, "decode");
    case "instanceof": {
      if (!(value instanceof node.ctor)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: node.name,
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value };
    }
    case "union":
      return convertUnion(node, value, path, issues, depth, maxDepth, decodeNode);
    case "xor":
      return convertXor(node, value, path, issues, depth, maxDepth, decodeNode);
    case "conditional": {
      const condIssues: Issue[] = [];
      const condRes = decodeNode(node.condition, value, path, condIssues, depth, maxDepth);
      if (condRes.ok) {
        return node.thenBranch === undefined
          ? { ok: true, value }
          : decodeNode(node.thenBranch, value, path, issues, depth, maxDepth);
      }
      return node.elseBranch === undefined
        ? { ok: true, value }
        : decodeNode(node.elseBranch, value, path, issues, depth, maxDepth);
    }
    case "intersection":
      return convertIntersection(node, value, path, issues, depth, maxDepth, decodeNode);
    case "refine": {
      const r = decodeNode(node.inner, value, path, issues, depth, maxDepth);
      if (!r.ok) return r;
      if (!testRefinement(node.check, r.value, depth, maxDepth)) {
        issues.push({
          path: node.check.path !== undefined ? [...path, ...node.check.path] : [...path],
          code: "custom",
          ...(node.check.message !== undefined ? { message: node.check.message } : {}),
        });
        return { ok: false, value: r.value };
      }
      return r;
    }
    case "codec": {
      if (node.builtin === "jsonString") {
        if (typeof value !== "string") {
          issues.push({
            path: [...path],
            code: "custom",
            expected: "jsonString",
            received: describeType(value),
          });
          return { ok: false, value };
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(value);
        } catch {
          issues.push({
            path: [...path],
            code: "custom",
            expected: "jsonString",
            received: describeType(value),
          });
          return { ok: false, value };
        }
        return decodeNode(node.domain, decoded, path, issues, depth, maxDepth);
      }
      const wRes = decodeNode(node.wire, value, path, issues, depth, maxDepth);
      if (!wRes.ok) return wRes;
      let decoded: unknown;
      try {
        decoded = node.decode.call(undefined, wRes.value);
      } catch (err) {
        issues.push({
          path: [...path],
          code: "custom",
          message: err instanceof Error ? err.message : `codec ${node.name} decode failed`,
        });
        return { ok: false, value };
      }
      return decodeNode(node.domain, decoded, path, issues, depth, maxDepth);
    }
    case "transform": {
      const r = decodeNode(node.inner, value, path, issues, depth, maxDepth);
      if (!r.ok) return r;
      try {
        return decodeNode(
          node.output,
          node.fn.call(undefined, r.value),
          path,
          issues,
          depth,
          maxDepth,
        );
      } catch (err) {
        issues.push({
          path: [...path],
          code: "custom",
          message: err instanceof Error ? err.message : `transform ${node.name} failed`,
        });
        return { ok: false, value };
      }
    }
    case "lazy":
      return decodeNode(node.getter().__ir, value, path, issues, depth + 1, maxDepth);
    case "custom": {
      if (!testPredicate(node.predicate, value)) {
        issues.push({
          path: [...path],
          code: "custom",
          expected: node.name,
          received: describeType(value),
        });
        return { ok: false, value };
      }
      return { ok: true, value };
    }
    default: {
      const _: never = node;
      void _;
      return { ok: false, value };
    }
  }
}

// ============================================================================
// Reference `encode` (Domain -> Wire with bidirectional Codec lifting)
// ============================================================================
export function encodeNode(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): ConvertResult {
  if (node.message === undefined) {
    return encodeNodeInner(node, value, path, issues, depth, maxDepth);
  }
  const startLen = issues.length;
  const res = encodeNodeInner(node, value, path, issues, depth, maxDepth);
  if (!res.ok) applyNodeMessage(issues, startLen, path.length, node.message);
  return res;
}

function encodeNodeInner(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): ConvertResult {
  if (depth > maxDepth) {
    issues.push({ path: [...path], code: "too_big", message: `max depth (${maxDepth}) exceeded` });
    return { ok: false, value };
  }

  switch (node.kind) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "blob":
    case "uint8array":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "never":
    case "literal":
    case "enum":
    case "instanceof":
    case "custom":
      return decodeNode(node, value, path, issues, depth, maxDepth);
    case "optional":
    case "default":
    case "catch":
    case "readonly":
      return encodeNode(node.inner, value, path, issues, depth, maxDepth);
    case "nullable":
      if (value === null) return { ok: true, value: null };
      return encodeNode(node.inner, value, path, issues, depth, maxDepth);
    case "undefinable":
      if (value === undefined) return { ok: true, value: undefined };
      return encodeNode(node.inner, value, path, issues, depth, maxDepth);
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
      return convertContainer(node, value, path, issues, depth, maxDepth, "encode");
    case "union":
      return convertUnion(node, value, path, issues, depth, maxDepth, encodeNode);
    case "xor":
      return convertXor(node, value, path, issues, depth, maxDepth, encodeNode);
    case "conditional": {
      if (refIsNode(node.condition, value, depth, maxDepth)) {
        return node.thenBranch === undefined
          ? { ok: true, value }
          : encodeNode(node.thenBranch, value, path, issues, depth, maxDepth);
      }
      return node.elseBranch === undefined
        ? { ok: true, value }
        : encodeNode(node.elseBranch, value, path, issues, depth, maxDepth);
    }
    case "intersection":
      return convertIntersection(node, value, path, issues, depth, maxDepth, encodeNode);
    case "refine": {
      // Validate & encode inner domain FIRST so node.check.fn never crashes on wrong-typed values
      const innerRes = encodeNode(node.inner, value, path, issues, depth, maxDepth);
      if (!innerRes.ok) return innerRes;
      if (!testRefinement(node.check, value, depth, maxDepth)) {
        issues.push({
          path: node.check.path !== undefined ? [...path, ...node.check.path] : [...path],
          code: "custom",
          ...(node.check.message !== undefined ? { message: node.check.message } : {}),
        });
        return { ok: false, value };
      }
      return innerRes;
    }
    case "codec": {
      const domRes = encodeNode(node.domain, value, path, issues, depth, maxDepth);
      if (!domRes.ok) return domRes;
      let encoded: unknown;
      try {
        encoded = node.encode.call(undefined, domRes.value);
      } catch (err) {
        issues.push({
          path: [...path],
          code: "custom",
          message: err instanceof Error ? err.message : `codec ${node.name} encode failed`,
        });
        return { ok: false, value };
      }
      return encodeNode(node.wire, encoded, path, issues, depth, maxDepth);
    }
    case "transform": {
      issues.push({
        path: [...path],
        code: "not_encodable",
        message: `One-way transform '${node.name}' cannot be encoded`,
      });
      return { ok: false, value };
    }
    case "lazy":
      return encodeNode(node.getter().__ir, value, path, issues, depth + 1, maxDepth);
    default: {
      const _: never = node;
      void _;
      return { ok: false, value };
    }
  }
}

// ============================================================================
// Reference domain diagnostics (mirrors `refIsNode` for `validateStringify`)
// ============================================================================
export function validateDomainNode(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): boolean {
  if (node.message === undefined) {
    return validateDomainNodeInner(node, value, path, issues, depth, maxDepth);
  }
  const startLen = issues.length;
  const ok = validateDomainNodeInner(node, value, path, issues, depth, maxDepth);
  if (!ok) applyNodeMessage(issues, startLen, path.length, node.message);
  return ok;
}

function validateDomainNodeInner(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): boolean {
  if (depth > maxDepth) {
    issues.push({ path: [...path], code: "too_big", message: `max depth (${maxDepth}) exceeded` });
    return false;
  }

  switch (node.kind) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "blob":
    case "uint8array":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "never":
    case "literal":
    case "enum":
    case "instanceof":
    case "custom":
      return decodeNodeInner(node, value, path, issues, depth, maxDepth).ok;
    case "optional":
    case "default":
    case "catch":
    case "readonly":
      return validateDomainNode(node.inner, value, path, issues, depth, maxDepth);
    case "nullable":
      return value === null || validateDomainNode(node.inner, value, path, issues, depth, maxDepth);
    case "undefinable":
      return (
        value === undefined || validateDomainNode(node.inner, value, path, issues, depth, maxDepth)
      );
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "object",
          received: describeType(value),
        });
        return false;
      }
      const obj = value as Record<string, unknown>;
      let ok = true;
      for (let i = 0; i < node.props.length; i++) {
        const prop = node.props[i]!;
        if (Object.hasOwn(obj, prop.key)) {
          path.push(prop.key);
          if (!validateDomainNode(prop.schema, obj[prop.key], path, issues, depth, maxDepth)) {
            ok = false;
          }
          path.pop();
        } else if (!prop.optional || hasPropertyDefault(prop.schema)) {
          const message = fieldMessage(prop.schema);
          issues.push({
            path: [...path, prop.key],
            code: "missing_key",
            expected: prop.key,
            ...(message !== undefined ? { message } : {}),
          });
          ok = false;
        }
      }
      if (
        node.extraKeys === "reject" ||
        node.minProps !== undefined ||
        node.maxProps !== undefined
      ) {
        const allKeys = Object.keys(obj);
        if (!checkSize(allKeys.length, node.minProps, node.maxProps, path, issues, " keys")) {
          ok = false;
        }
        if (node.extraKeys === "reject") {
          const known = declaredKeys(node);
          for (let i = 0; i < allKeys.length; i++) {
            const k = allKeys[i]!;
            if (!known.has(k)) {
              issues.push({ path: [...path, k], code: "unrecognized_key" });
              ok = false;
            }
          }
        }
      }
      return ok;
    }
    case "array": {
      if (!Array.isArray(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "array",
          received: describeType(value),
        });
        return false;
      }
      const arr = value as readonly unknown[];
      let ok = checkSize(arr.length, node.min, node.max, path, issues);
      for (let i = 0; i < arr.length; i++) {
        path.push(i);
        if (!validateDomainNode(node.item, arr[i], path, issues, depth, maxDepth)) ok = false;
        path.pop();
      }
      if (ok && node.unique && !hasUniqueItems(arr)) {
        issues.push({ path: [...path], code: "not_unique" });
        ok = false;
      }
      return ok;
    }
    case "tuple": {
      if (!Array.isArray(value)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "array",
          received: describeType(value),
        });
        return false;
      }
      const arr = value as readonly unknown[];
      if (node.rest === undefined) {
        if (arr.length !== node.items.length) {
          issues.push({
            path: [...path],
            code: arr.length < node.items.length ? "too_small" : "too_big",
            expected: `= ${node.items.length} items`,
          });
          return false;
        }
      } else if (arr.length < node.items.length) {
        issues.push({
          path: [...path],
          code: "too_small",
          expected: `>= ${node.items.length} items`,
        });
        return false;
      }
      let ok = true;
      for (let i = 0; i < node.items.length; i++) {
        path.push(i);
        if (!validateDomainNode(node.items[i]!, arr[i], path, issues, depth, maxDepth)) ok = false;
        path.pop();
      }
      if (node.rest !== undefined) {
        for (let i = node.items.length; i < arr.length; i++) {
          path.push(i);
          if (!validateDomainNode(node.rest, arr[i], path, issues, depth, maxDepth)) ok = false;
          path.pop();
        }
      }
      return ok;
    }
    case "record": {
      let invalidType = typeof value !== "object" || value === null || Array.isArray(value);
      if (!invalidType && node.plainObject) {
        const proto: unknown = Object.getPrototypeOf(value);
        invalidType = proto !== Object.prototype && proto !== null;
      }
      if (invalidType) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "object",
          received: describeType(value),
        });
        return false;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      let ok = checkSize(keys.length, node.minProps, node.maxProps, path, issues, " keys");
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        path.push(k);
        const rk = validateDomainNode(node.key, k, path, issues, depth, maxDepth);
        const rv = validateDomainNode(node.value, obj[k], path, issues, depth, maxDepth);
        path.pop();
        if (!rk || !rv) ok = false;
      }
      return ok;
    }
    case "map": {
      if (!(value instanceof Map)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "Map",
          received: describeType(value),
        });
        return false;
      }
      let ok = checkSize(value.size, node.min, node.max, path, issues);
      let idx = 0;
      for (const [k, v] of value.entries()) {
        path.push(idx);
        const rk = validateDomainNode(node.key, k, path, issues, depth, maxDepth);
        const rv = validateDomainNode(node.value, v, path, issues, depth, maxDepth);
        path.pop();
        if (!rk || !rv) ok = false;
        idx++;
      }
      return ok;
    }
    case "set": {
      if (!(value instanceof Set)) {
        issues.push({
          path: [...path],
          code: "invalid_type",
          expected: "Set",
          received: describeType(value),
        });
        return false;
      }
      let ok = checkSize(value.size, node.min, node.max, path, issues);
      let idx = 0;
      for (const item of value.values()) {
        path.push(idx);
        if (!validateDomainNode(node.item, item, path, issues, depth, maxDepth)) ok = false;
        path.pop();
        idx++;
      }
      return ok;
    }
    case "union": {
      const disc = eventDispatch(node);
      if (disc) {
        const branch = eventBranch(disc, value, path, issues);
        return branch ? validateDomainNode(branch, value, path, issues, depth, maxDepth) : false;
      }
      const branchLists: Issue[][] = [];
      for (const option of node.options) {
        const branchIssues: Issue[] = [];
        if (validateDomainNode(option, value, path, branchIssues, depth, maxDepth)) return true;
        branchLists.push(branchIssues);
      }
      for (const issue of selectBestUnionIssues(branchLists, path)) issues.push(issue);
      return false;
    }
    case "xor": {
      let matched = 0;
      for (let i = 0; i < node.options.length; i++) {
        const branchIssues: Issue[] = [];
        if (validateDomainNode(node.options[i]!, value, path, branchIssues, depth, maxDepth)) {
          if (++matched > 1) break;
        }
      }
      if (matched === 1) return true;
      issues.push({
        path: [...path],
        code: "invalid_union",
        message:
          matched === 0
            ? "Input did not match any xor branch"
            : "Input matched multiple xor branches (expected exactly 1)",
      });
      return false;
    }
    case "conditional": {
      if (refIsNode(node.condition, value, depth, maxDepth)) {
        return node.thenBranch === undefined
          ? true
          : validateDomainNode(node.thenBranch, value, path, issues, depth, maxDepth);
      }
      return node.elseBranch === undefined
        ? true
        : validateDomainNode(node.elseBranch, value, path, issues, depth, maxDepth);
    }
    case "intersection": {
      const lOk = validateDomainNode(node.left, value, path, issues, depth, maxDepth);
      const rOk = validateDomainNode(node.right, value, path, issues, depth, maxDepth);
      return lOk && rOk;
    }
    case "refine": {
      if (!validateDomainNode(node.inner, value, path, issues, depth, maxDepth)) return false;
      if (!testRefinement(node.check, value, depth, maxDepth)) {
        issues.push({
          path: node.check.path !== undefined ? [...path, ...node.check.path] : [...path],
          code: "custom",
          ...(node.check.message !== undefined ? { message: node.check.message } : {}),
        });
        return false;
      }
      return true;
    }
    case "codec":
      return validateDomainNode(node.domain, value, path, issues, depth, maxDepth);
    case "transform":
      return validateDomainNode(node.output, value, path, issues, depth, maxDepth);
    case "lazy":
      return validateDomainNode(node.getter().__ir, value, path, issues, depth + 1, maxDepth);
    default: {
      const _: never = node;
      void _;
      return false;
    }
  }
}
