import { acceptsNumber, checkMultipleOf } from "../ir/numbers.ts";
import { acceptsString, testPattern } from "../ir/template.ts";
import {
  unionDiscriminator,
  hasPropertyDefault,
  fieldMessage,
  canReturnSameRef,
  isEncodableNode,
  isNodePureIdentity,
} from "../ir/walk.ts";
import { checkFormatExtra, FORMAT_PATTERNS } from "../ir/formats.ts";
import type {
  AnySchema,
  CheckFn,
  EncodableSchema,
  IRNode,
  ObjectNode,
  UnionNode,
  InferIn,
  InferOut,
  IsEncodable,
} from "../ir/nodes.ts";
import {
  checkRecordKeyCount,
  claimRecordKey,
  describeType,
  matchesMime,
  escStr,
  stringifyJsonWire,
  hasUniqueItems,
  mergeIntersect,
  shareUnchanged,
  setSafeProp,
  testPredicate,
  checkedJson,
  requireJsonText,
  runFactory,
} from "./helpers.ts";
import type { Issue, PathSegment, Result } from "./result.ts";
import { ValidationError } from "./result.ts";
import {
  compileFastDecode,
  compileFastEncode,
  compileFastIs,
  compileFastStringify,
  REF_FAIL,
} from "./fast-plan.ts";

import { depthLimit, DEFAULT_MAX_DEPTH } from "../ir/walk.ts";
export { DEFAULT_MAX_DEPTH };

export interface RefOptions {
  readonly maxDepth?: number;
}

function testRefinement(check: CheckFn, value: unknown, depth: number, maxDepth: number): boolean {
  return testPredicate(check.fn, value, check.usesDepth ? maxDepth - depth : undefined);
}

const knownKeys = new WeakMap<ObjectNode, ReadonlySet<string>>();
function declaredKeys(node: ObjectNode) {
  let keys = knownKeys.get(node);
  if (!keys) {
    keys = new Set(node.props.map((p) => p.key));
    knownKeys.set(node, keys);
  }
  return keys;
}
interface Dispatch {
  readonly key: string;
  readonly cases: ReadonlyMap<unknown, IRNode>;
  readonly expected: string;
}

// Cache decisions about the immutable schema only. Read every input afresh.
const dispatches = new WeakMap<UnionNode, Dispatch | null>();
function eventDispatch(node: UnionNode): Dispatch | null {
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

function eventBranch(disc: Dispatch, value: unknown, path?: PathSegment[], issues?: Issue[]) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (path) issues?.push({ path: [...path], code: "invalid_union" });
    return;
  }
  if (!Object.hasOwn(value, disc.key)) {
    if (path) issues?.push({ path: [...path, disc.key], code: "missing_key", expected: disc.key });
    return;
  }
  const tag = (value as Record<string, unknown>)[disc.key];
  const branch = disc.cases.get(tag);
  if (!branch && path)
    issues?.push({
      path: [...path, disc.key],
      code: "invalid_enum",
      expected: disc.expected,
      received: describeType(tag),
    });
  return branch;
}

function convertUnion(
  node: UnionNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
  convert: typeof decodeNode,
) {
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

function selectBestUnionIssues(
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

// ============================================================================
// Reference `is` (checks whether `value` conforms to Domain / Output type)
// ============================================================================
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
      if (!(value instanceof Date)) return false;
      const ms = value.getTime();
      if (Number.isNaN(ms)) return false;
      if (node.min !== undefined && ms < node.min) return false;
      if (node.max !== undefined && ms > node.max) return false;
      return true;
    }
    case "blob": {
      if (node.file) {
        if (typeof File !== "function" || !(value instanceof File)) return false;
      } else if (typeof Blob !== "function" || !(value instanceof Blob)) {
        return false;
      }
      if (node.minSize !== undefined && value.size < node.minSize) return false;
      if (node.maxSize !== undefined && value.size > node.maxSize) return false;
      if (node.mime !== undefined && !matchesMime(value.type, node.mime)) return false;
      return true;
    }
    case "uint8array": {
      if (!(value instanceof Uint8Array)) return false;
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
      if (!(value instanceof Map)) return false;
      if (node.min !== undefined && value.size < node.min) return false;
      if (node.max !== undefined && value.size > node.max) return false;
      for (const [k, v] of value.entries()) {
        if (!refIsNode(node.key, k, depth, maxDepth)) return false;
        if (!refIsNode(node.value, v, depth, maxDepth)) return false;
      }
      return true;
    }
    case "set": {
      if (!(value instanceof Set)) return false;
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
  }
}

function applyNodeMessage(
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

// ============================================================================
// Reference `decode` (Wire -> Domain with full path issues + maxDepth guard)
// ============================================================================
function decodeNode(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): { ok: boolean; value: unknown } {
  if (node.message === undefined) {
    return decodeNodeInner(node, value, path, issues, depth, maxDepth);
  }
  const startLen = issues.length;
  const res = decodeNodeInner(node, value, path, issues, depth, maxDepth);
  if (!res.ok) applyNodeMessage(issues, startLen, path.length, node.message);
  return res;
}

function checkSize(
  size: number,
  min: number | undefined,
  max: number | undefined,
  path: PathSegment[],
  issues: Issue[],
  unit = " items",
): boolean {
  const start = issues.length;
  if (min !== undefined && size < min)
    issues.push({ path: [...path], code: "too_small", expected: `>= ${min}${unit}` });
  if (max !== undefined && size > max)
    issues.push({ path: [...path], code: "too_big", expected: `<= ${max}${unit}` });
  return issues.length === start;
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
): { ok: boolean; value: unknown } {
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
        if (!checkSize(allKeys.length, node.minProps, node.maxProps, path, issues, " keys"))
          ok = false;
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
      if (ok && (node.minProps !== undefined || node.maxProps !== undefined))
        ok = checkSize(
          Object.keys(out).length,
          node.minProps,
          node.maxProps,
          path,
          issues,
          " keys",
        );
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
        } else ok = false;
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
      if (ok && !isNodePureIdentity(node.key, undefined, mode))
        ok = checkRecordKeyCount(
          keys.length,
          Object.keys(out).length,
          path,
          issues,
          node.minProps,
          node.message,
        );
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
      if (ok && out.size !== value.size)
        ok = checkSize(out.size, node.min, undefined, path, issues);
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
      if (ok && out.size !== value.size)
        ok = checkSize(out.size, node.min, undefined, path, issues);
      return { ok, value: out };
    }
  }
}

function decodeNodeInner(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): { ok: boolean; value: unknown } {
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
    case "xor": {
      let matched = 0;
      let winner: unknown;
      for (let i = 0; i < node.options.length; i++) {
        const branchIssues: Issue[] = [];
        const r = decodeNode(node.options[i]!, value, path, branchIssues, depth, maxDepth);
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
    case "intersection": {
      const rLeft = decodeNode(node.left, value, path, issues, depth, maxDepth);
      const rRight = decodeNode(node.right, value, path, issues, depth, maxDepth);
      if (!rLeft.ok || !rRight.ok) return { ok: false, value };
      return mergeIntersect(rLeft.value, rRight.value, path, issues);
    }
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
  }
}

// ============================================================================
// Reference `encode` (Domain -> Wire with bidirectional Codec lifting)
// ============================================================================
function encodeNode(
  node: IRNode,
  value: unknown,
  path: PathSegment[],
  issues: Issue[],
  depth: number,
  maxDepth: number,
): { ok: boolean; value: unknown } {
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
): { ok: boolean; value: unknown } {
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
    case "xor": {
      let matched = 0;
      let winner: unknown;
      for (let i = 0; i < node.options.length; i++) {
        const branchIssues: Issue[] = [];
        const r = encodeNode(node.options[i]!, value, path, branchIssues, depth, maxDepth);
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
    case "intersection": {
      const rLeft = encodeNode(node.left, value, path, issues, depth, maxDepth);
      const rRight = encodeNode(node.right, value, path, issues, depth, maxDepth);
      if (!rLeft.ok || !rRight.ok) return { ok: false, value };
      return mergeIntersect(rLeft.value, rRight.value, path, issues);
    }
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
  }
}

// ============================================================================
// Reference `stringify` (serializes a valid Domain value to JSON Wire string)
// ============================================================================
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
      if (typeof node.value === "bigint")
        throw new TypeError("Cannot JSON-stringify bigint literal");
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
        const propVal = obj[prop.key];
        if (propVal === undefined) continue;
        if (!first) out += ",";
        first = false;
        out += escStr(prop.key) + ":" + refStringifyNode(prop.schema, propVal, depth, maxDepth);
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
        const v = obj[k];
        if (v === undefined) continue;
        if (!first) out += ",";
        first = false;
        out += escStr(key) + ":" + refStringifyNode(node.value, v, depth, maxDepth);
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
      if (!isEncodableNode(node)) return JSON.stringify(value) ?? "null";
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
  }
}

// Public typed Reference API
export function refIs<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): value is InferOut<S> {
  const maxDepth = depthLimit(schema.__ir, opts?.maxDepth);
  if (opts === undefined) {
    const fast = compileFastIs(schema.__ir);
    if (fast !== null) return fast(value);
  }
  return refIsNode(schema.__ir, value, 0, maxDepth);
}

export function refDecode<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): Result<InferOut<S>> {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  if (opts === undefined) {
    const fast = compileFastDecode(ir);
    if (fast !== null) {
      const fastVal = fast(value);
      if (fastVal !== REF_FAIL) return { ok: true, value: fastVal as InferOut<S> };
    }
  }
  const issues: Issue[] = [];
  const res = decodeNode(ir, value, [], issues, 0, maxDepth);
  if (!res.ok) return { ok: false, issues };
  return { ok: true, value: res.value as InferOut<S> };
}

export function refParse<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): InferOut<S> {
  const res = refDecode(schema, value, opts);
  if (!res.ok) throw new ValidationError(res.issues);
  return res.value;
}

export function refEncode<S extends EncodableSchema>(
  schema: S,
  value: InferOut<S>,
  opts?: RefOptions,
): IsEncodable<S> extends true ? Result<InferIn<S>> : never {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  if (opts === undefined) {
    const fast = compileFastEncode(ir);
    if (fast !== null) {
      const fastVal = fast(value);
      if (fastVal !== REF_FAIL) {
        return { ok: true, value: fastVal as InferIn<S> } as IsEncodable<S> extends true
          ? Result<InferIn<S>>
          : never;
      }
    }
  }
  const issues: Issue[] = [];
  const res = encodeNode(ir, value, [], issues, 0, maxDepth);
  const out: Result<InferIn<S>> = res.ok
    ? { ok: true, value: res.value as InferIn<S> }
    : { ok: false, issues };
  return out as IsEncodable<S> extends true ? Result<InferIn<S>> : never;
}

export function refStringify<S extends AnySchema>(
  schema: S,
  value: InferOut<S>,
  opts?: RefOptions,
): string {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  if (opts === undefined) {
    const fast = compileFastStringify(ir);
    if (fast !== null) return fast(value);
  }
  return refStringifyNode(ir, value, 0, maxDepth);
}

export function refValidateStringify<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): Result<string> {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  const fastIs = opts === undefined ? compileFastIs(ir) : null;
  if (fastIs !== null ? fastIs(value) : refIsNode(ir, value, 0, maxDepth)) {
    const fastStr = opts === undefined ? compileFastStringify(ir) : null;
    return checkedJson(() =>
      fastStr !== null ? fastStr(value) : refStringifyNode(ir, value, 0, maxDepth),
    );
  }
  const issues: Issue[] = [];
  encodeNode(ir, value, [], issues, 0, maxDepth);
  if (issues.length === 0) {
    issues.push({
      path: [],
      code: "invalid_type",
      expected: "valid domain value",
      received: describeType(value),
    });
  }
  return { ok: false, issues };
}
