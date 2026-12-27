import { ESCAPE_FREE_FORMATS } from "../ir/formats.ts";
import type { IRNode, ObjectNode, UnionNode } from "../ir/nodes.ts";
import { isJsonSafeString } from "../ir/regex.ts";
import { acceptsString } from "../ir/template.ts";
import {
  canAcceptUndefined,
  canReturnSameRef,
  isSafePlainKey,
  hasPropertyDefault,
  objectBranch,
  unionDiscriminator,
} from "../ir/walk.ts";
import { acceptsNumber } from "../ir/numbers.ts";
import { escStr, matchesMime, shareUnchanged, testPredicate } from "./helpers.ts";

export const REF_FAIL = Symbol("ref_fail");

type GuardFn = (v: unknown) => boolean;
type CodecFn = (v: unknown) => unknown;
type StrFn = (v: unknown) => string;

const isCache = new WeakMap<IRNode, GuardFn | null>();
const decCache = new WeakMap<IRNode, CodecFn | null>();
const encCache = new WeakMap<IRNode, CodecFn | null>();
const strCache = new WeakMap<IRNode, StrFn | null>();

function containsUserCallback(node: IRNode): boolean {
  switch (node.kind) {
    case "refine":
    case "custom":
    case "lazy":
      return true;
    case "codec":
      return (
        node.builtin === undefined ||
        containsUserCallback(node.wire) ||
        containsUserCallback(node.domain)
      );
    case "transform":
      return (
        node.builtin === undefined ||
        containsUserCallback(node.inner) ||
        containsUserCallback(node.output)
      );
    case "default":
    case "catch":
      return node.isFactory || containsUserCallback(node.inner);
    case "optional":
    case "nullable":
    case "undefinable":
    case "readonly":
      return containsUserCallback(node.inner);
    case "object":
      return node.props.some((p) => containsUserCallback(p.schema));
    case "array":
    case "set":
      return containsUserCallback(node.item);
    case "tuple":
      return (
        node.items.some(containsUserCallback) ||
        (node.rest !== undefined && containsUserCallback(node.rest))
      );
    case "record":
    case "map":
      return containsUserCallback(node.key) || containsUserCallback(node.value);
    case "union":
    case "xor":
      return node.options.some(containsUserCallback);
    case "intersection":
      return containsUserCallback(node.left) || containsUserCallback(node.right);
    case "conditional":
      return (
        containsUserCallback(node.condition) ||
        (node.thenBranch !== undefined && containsUserCallback(node.thenBranch)) ||
        (node.elseBranch !== undefined && containsUserCallback(node.elseBranch))
      );
    default:
      return false;
  }
}

function compileObjectIs(node: ObjectNode, skipKey?: string): GuardFn | null {
  if (node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined) {
    return null;
  }
  const props = skipKey === undefined ? node.props : node.props.filter((p) => p.key !== skipKey);
  const reqKeys: string[] = [];
  const reqFns: GuardFn[] = [];
  const optKeys: string[] = [];
  const optFns: GuardFn[] = [];
  const ownKeys: string[] = skipKey !== undefined ? [skipKey] : [];
  let hasReqCallback = false;
  if (skipKey !== undefined && !isSafePlainKey(skipKey)) return null;

  for (let i = 0; i < props.length; i++) {
    const p = props[i]!;
    if (!isSafePlainKey(p.key)) return null;
    if (canAcceptUndefined(p.schema, "domain")) return null;
    const fn = compileFastIs(p.schema);
    if (fn === null) return null;
    if (!p.optional || hasPropertyDefault(p.schema)) {
      reqKeys.push(p.key);
      reqFns.push(fn);
      ownKeys.push(p.key);
      if (containsUserCallback(p.schema)) hasReqCallback = true;
    } else {
      optKeys.push(p.key);
      optFns.push(fn);
    }
  }

  const checkOwnAll = (o: Record<string, unknown>): boolean => {
    if (Object.getPrototypeOf(o) === null) return true;
    for (let i = 0; i < ownKeys.length; i++) {
      if (!Object.hasOwn(o, ownKeys[i]!)) return false;
    }
    return true;
  };

  if (hasReqCallback) {
    const rn = reqKeys.length;
    const on = optKeys.length;
    return (v: unknown): boolean => {
      if (typeof v !== "object" || v === null) return false;
      const o = v as Record<string, unknown>;
      const plain = Object.getPrototypeOf(o) === Object.prototype;
      if (!plain && ownKeys.length > 0 && !checkOwnAll(o)) return false;
      if (Array.isArray(o)) return false;
      for (let i = 0; i < rn; i++) {
        const val = o[reqKeys[i]!];
        if (val === undefined || !reqFns[i]!(val)) return false;
      }
      for (let i = 0; i < on; i++) {
        const k = optKeys[i]!;
        if (plain) {
          const val = o[k];
          if (val !== undefined) {
            if (!optFns[i]!(val)) return false;
          } else if (k in o) {
            return false;
          }
        } else if (Object.hasOwn(o, k)) {
          if (!optFns[i]!(o[k])) return false;
        }
      }
      return true;
    };
  }

  if (optKeys.length === 0) {
    const n = reqKeys.length;
    if (n === 1) {
      const k0 = reqKeys[0]!;
      const f0 = reqFns[0]!;
      return (v: unknown): boolean => {
        if (typeof v !== "object" || v === null) return false;
        const o = v as Record<string, unknown>;
        if (!f0(o[k0])) return false;
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
        return !Array.isArray(o);
      };
    }
    if (n === 2) {
      const k0 = reqKeys[0]!,
        k1 = reqKeys[1]!;
      const f0 = reqFns[0]!,
        f1 = reqFns[1]!;
      return (v: unknown): boolean => {
        if (typeof v !== "object" || v === null) return false;
        const o = v as Record<string, unknown>;
        if (!f0(o[k0]) || !f1(o[k1])) return false;
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
        return !Array.isArray(o);
      };
    }
    if (n === 3) {
      const k0 = reqKeys[0]!,
        k1 = reqKeys[1]!,
        k2 = reqKeys[2]!;
      const f0 = reqFns[0]!,
        f1 = reqFns[1]!,
        f2 = reqFns[2]!;
      return (v: unknown): boolean => {
        if (typeof v !== "object" || v === null) return false;
        const o = v as Record<string, unknown>;
        if (!f0(o[k0]) || !f1(o[k1]) || !f2(o[k2])) return false;
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
        return !Array.isArray(o);
      };
    }
    if (n === 4) {
      const k0 = reqKeys[0]!,
        k1 = reqKeys[1]!,
        k2 = reqKeys[2]!,
        k3 = reqKeys[3]!;
      const f0 = reqFns[0]!,
        f1 = reqFns[1]!,
        f2 = reqFns[2]!,
        f3 = reqFns[3]!;
      return (v: unknown): boolean => {
        if (typeof v !== "object" || v === null) return false;
        const o = v as Record<string, unknown>;
        if (!f0(o[k0]) || !f1(o[k1]) || !f2(o[k2]) || !f3(o[k3])) return false;
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
        return !Array.isArray(o);
      };
    }
    if (n === 5) {
      const k0 = reqKeys[0]!,
        k1 = reqKeys[1]!,
        k2 = reqKeys[2]!,
        k3 = reqKeys[3]!,
        k4 = reqKeys[4]!;
      const f0 = reqFns[0]!,
        f1 = reqFns[1]!,
        f2 = reqFns[2]!,
        f3 = reqFns[3]!,
        f4 = reqFns[4]!;
      return (v: unknown): boolean => {
        if (typeof v !== "object" || v === null) return false;
        const o = v as Record<string, unknown>;
        if (!f0(o[k0]) || !f1(o[k1]) || !f2(o[k2]) || !f3(o[k3]) || !f4(o[k4])) return false;
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
        return !Array.isArray(o);
      };
    }
    return (v: unknown): boolean => {
      if (typeof v !== "object" || v === null) return false;
      const o = v as Record<string, unknown>;
      for (let i = 0; i < n; i++) {
        if (!reqFns[i]!(o[reqKeys[i]!])) return false;
      }
      if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
      return !Array.isArray(o);
    };
  }

  const rn = reqKeys.length;
  const on = optKeys.length;
  return (v: unknown): boolean => {
    if (typeof v !== "object" || v === null) return false;
    const o = v as Record<string, unknown>;
    for (let i = 0; i < rn; i++) {
      if (!reqFns[i]!(o[reqKeys[i]!])) return false;
    }
    const plain = Object.getPrototypeOf(o) === Object.prototype;
    if (!plain && ownKeys.length > 0 && !checkOwnAll(o)) return false;
    if (Array.isArray(o)) return false;
    for (let i = 0; i < on; i++) {
      const k = optKeys[i]!;
      if (plain) {
        const val = o[k];
        if (val !== undefined) {
          if (!optFns[i]!(val)) return false;
        } else if (k in o) {
          return false;
        }
      } else if (Object.hasOwn(o, k)) {
        if (!optFns[i]!(o[k])) return false;
      }
    }
    return true;
  };
}

export function compileFastIs(node: IRNode): GuardFn | null {
  const cached = isCache.get(node);
  if (cached !== undefined) return cached;
  isCache.set(node, null);
  const fn = buildFastIs(node);
  isCache.set(node, fn);
  return fn;
}

function buildFastIs(node: IRNode): GuardFn | null {
  switch (node.kind) {
    case "string": {
      const { min, max, startsWith, endsWith, includes, format, pattern } = node;
      const hasExtra =
        startsWith !== undefined ||
        endsWith !== undefined ||
        includes !== undefined ||
        format !== undefined ||
        pattern !== undefined;
      if (!hasExtra) {
        if (min === undefined && max === undefined) return (v) => typeof v === "string";
        if (min !== undefined && max === undefined) {
          return (v) => typeof v === "string" && v.length >= min;
        }
        if (min === undefined && max !== undefined) {
          return (v) => typeof v === "string" && v.length <= max;
        }
        if (min === max) return (v) => typeof v === "string" && v.length === min;
        return (v) => typeof v === "string" && v.length >= min! && v.length <= max!;
      }
      const fastRe =
        pattern instanceof RegExp && !pattern.global && !pattern.sticky ? pattern : undefined;
      if (
        fastRe !== undefined &&
        startsWith === undefined &&
        endsWith === undefined &&
        includes === undefined &&
        format === undefined
      ) {
        if (min !== undefined && max !== undefined) {
          return (v) =>
            typeof v === "string" && v.length >= min && v.length <= max && fastRe.test(v);
        }
        if (min !== undefined)
          return (v) => typeof v === "string" && v.length >= min && fastRe.test(v);
        if (max !== undefined)
          return (v) => typeof v === "string" && v.length <= max && fastRe.test(v);
        return (v) => typeof v === "string" && fastRe.test(v);
      }
      return (v) => acceptsString(node, v);
    }
    case "number": {
      const { int, safeInt, min, max, exclusiveMin, exclusiveMax, multipleOf } = node;
      if (exclusiveMin === undefined && exclusiveMax === undefined && multipleOf === undefined) {
        if (safeInt) {
          if (min !== undefined && max !== undefined) {
            return (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
          }
          if (min !== undefined) {
            return (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
          }
          if (max !== undefined) {
            return (v) => typeof v === "number" && Number.isSafeInteger(v) && v <= max;
          }
          return (v) => typeof v === "number" && Number.isSafeInteger(v);
        }
        if (int) {
          if (min !== undefined && max !== undefined) {
            return (v) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
          }
          if (min !== undefined) {
            return (v) => typeof v === "number" && Number.isInteger(v) && v >= min;
          }
          if (max !== undefined) {
            return (v) => typeof v === "number" && Number.isInteger(v) && v <= max;
          }
          return (v) => typeof v === "number" && Number.isInteger(v);
        }
      }
      return (v) => acceptsNumber(node, v);
    }
    case "boolean":
      return (v) => typeof v === "boolean";
    case "bigint": {
      const { min, max } = node;
      return (v) =>
        typeof v === "bigint" && (min === undefined || v >= min) && (max === undefined || v <= max);
    }
    case "date": {
      const { min, max } = node;
      return (v) => {
        if (!(v instanceof Date)) return false;
        const ms = v.getTime();
        return (
          !Number.isNaN(ms) && (min === undefined || ms >= min) && (max === undefined || ms <= max)
        );
      };
    }
    case "blob": {
      const { file, minSize, maxSize, mime } = node;
      return (v) => {
        if (file) {
          if (typeof File !== "function" || !(v instanceof File)) return false;
        } else if (typeof Blob !== "function" || !(v instanceof Blob)) {
          return false;
        }
        return (
          (minSize === undefined || !(v.size < minSize)) &&
          (maxSize === undefined || !(v.size > maxSize)) &&
          (mime === undefined || matchesMime(v.type, mime))
        );
      };
    }
    case "uint8array": {
      const { min, max } = node;
      return (v) =>
        v instanceof Uint8Array &&
        (min === undefined || !(v.byteLength < min)) &&
        (max === undefined || !(v.byteLength > max));
    }
    case "symbol":
      return (v) => typeof v === "symbol";
    case "null":
      return (v) => v === null;
    case "undefined":
      return (v) => v === undefined;
    case "unknown":
      return () => true;
    case "never":
      return () => false;
    case "literal": {
      const val = node.value;
      return (v) => v === val;
    }
    case "enum": {
      const vals = node.values;
      if (vals.length === 1) {
        const v0 = vals[0];
        return (v) => v === v0;
      }
      if (vals.length === 2) {
        const v0 = vals[0],
          v1 = vals[1];
        return (v) => v === v0 || v === v1;
      }
      if (vals.length === 3) {
        const v0 = vals[0],
          v1 = vals[1],
          v2 = vals[2];
        return (v) => v === v0 || v === v1 || v === v2;
      }
      // Set uses SameValueZero. A NaN literal never matches under strict equality.
      const set = new Set<unknown>(vals);
      set.delete(NaN);
      return (v) => set.has(v);
    }
    case "optional":
    case "default":
    case "catch":
    case "readonly":
      return compileFastIs(node.inner);
    case "nullable": {
      const inner = compileFastIs(node.inner);
      return inner === null ? null : (v) => v === null || inner(v);
    }
    case "undefinable": {
      const inner = compileFastIs(node.inner);
      return inner === null ? null : (v) => v === undefined || inner(v);
    }
    case "codec":
      return compileFastIs(node.domain);
    case "transform":
      return compileFastIs(node.output);
    case "refine": {
      if (node.check.usesDepth) return null;
      const inner = compileFastIs(node.inner);
      if (inner === null) return null;
      const fn = node.check.fn;
      return (v) => inner(v) && testPredicate(fn, v);
    }
    case "object":
      return compileObjectIs(node);
    case "array": {
      if (node.unique) return null;
      const itemFn = compileFastIs(node.item);
      if (itemFn === null) return null;
      const { min, max } = node;
      return (v) => {
        if (!Array.isArray(v)) return false;
        const len = v.length;
        if (min !== undefined && len < min) return false;
        if (max !== undefined && len > max) return false;
        for (let i = 0; i < len; i++) {
          if (!itemFn(v[i])) return false;
        }
        return true;
      };
    }
    case "union":
      return compileDiscriminatedUnionIs(node);
    default:
      return null;
  }
}

function compileDiscriminatedUnionIs(node: UnionNode): GuardFn | null {
  const disc = unionDiscriminator(node);
  if (disc === undefined || !isSafePlainKey(disc.key)) return null;
  const key = disc.key;
  const branches = new Map<unknown, GuardFn>();
  for (let i = 0; i < disc.cases.length; i++) {
    const c = disc.cases[i]!;
    const objNode = objectBranch(node.options[c.branchIndex]!);
    if (objNode === undefined) return null;
    const fn = compileObjectIs(objNode, key);
    if (fn === null) return null;
    branches.set(c.value, fn);
  }
  return (v: unknown): boolean => {
    if (typeof v !== "object" || v === null) return false;
    const o = v as Record<string, unknown>;
    const fn = branches.get(o[key]);
    return fn !== undefined && fn(o);
  };
}

export function compileFastDecode(node: IRNode): CodecFn | null {
  return compileConversion(node, "decode");
}

export function compileFastEncode(node: IRNode): CodecFn | null {
  return compileConversion(node, "encode");
}

type Direction = "decode" | "encode";

function compileConversion(node: IRNode, mode: Direction): CodecFn | null {
  const cache = mode === "decode" ? decCache : encCache;
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  cache.set(node, null);
  const fn = buildConversion(node, mode);
  cache.set(node, fn);
  return fn;
}

function buildConversion(node: IRNode, mode: Direction): CodecFn | null {
  const child = mode === "decode" ? compileFastDecode : compileFastEncode;
  switch (node.kind) {
    case "optional":
    case "readonly":
      return child(node.inner);
    case "nullable": {
      const inner = child(node.inner);
      return inner === null ? null : (v) => (v === null ? null : inner(v));
    }
    case "undefinable": {
      const inner = child(node.inner);
      return inner === null ? null : (v) => (v === undefined ? undefined : inner(v));
    }
    case "catch":
      return mode === "encode" ? child(node.inner) : null;
    case "default": {
      if (mode === "encode") return child(node.inner);
      if (node.isFactory) return null;
      const inner = child(node.inner);
      if (inner === null) return null;
      const dv = node.defaultValue;
      return (v) => (v === undefined ? dv : inner(v));
    }
    case "refine": {
      if (node.check.usesDepth || mode === "encode") return null;
      const inner = child(node.inner);
      if (inner === null) return null;
      const fn = node.check.fn;
      return (v) => {
        const d = inner(v);
        return d !== REF_FAIL && testPredicate(fn, d) ? d : REF_FAIL;
      };
    }
    case "codec": {
      if (
        node.builtin !== "intString" &&
        node.builtin !== "numberString" &&
        node.builtin !== "isoDateTime" &&
        node.builtin !== "isoDate" &&
        node.builtin !== "bigintString"
      ) {
        return null;
      }
      const first = child(mode === "decode" ? node.wire : node.domain);
      const last = child(mode === "decode" ? node.domain : node.wire);
      if (first === null || last === null) return null;
      const convert = node[mode];
      return (v) => {
        const d = first(v);
        return d === REF_FAIL ? REF_FAIL : last(convert(d));
      };
    }
    case "transform": {
      if (mode === "encode" || node.builtin === undefined) return null;
      const inner = child(node.inner);
      if (inner === null) return null;
      const op = node.builtin;
      return (v) => {
        const d = inner(v);
        if (d === REF_FAIL) return REF_FAIL;
        const s = d as string;
        return op === "trim" ? s.trim() : op === "toLowerCase" ? s.toLowerCase() : s.toUpperCase();
      };
    }
    case "array": {
      if (node.unique) return null;
      const itemFn = child(node.item);
      if (itemFn === null) return null;
      const { min, max } = node;
      const mayShare = canReturnSameRef(node.item);
      return (v) => {
        if (!Array.isArray(v)) return REF_FAIL;
        const arr = v as readonly unknown[];
        const len = arr.length;
        if (min !== undefined && len < min) return REF_FAIL;
        if (max !== undefined && len > max) return REF_FAIL;
        const out = new Array<unknown>(len);
        for (let i = 0; i < len; i++) {
          const d = itemFn(arr[i]);
          if (d === REF_FAIL) return REF_FAIL;
          out[i] = d;
        }
        if (mayShare) return shareUnchanged(arr, out);
        return out;
      };
    }
    case "object":
      return compileObjectConversion(node, mode);
    case "union":
      return compileDiscriminatedUnionConversion(node, mode);
    default: {
      const guard = compileFastIs(node);
      return guard === null ? null : (v) => (guard(v) ? v : REF_FAIL);
    }
  }
}

function compileObjectConversion(
  node: ObjectNode,
  mode: "decode" | "encode",
  skipKey?: string,
): CodecFn | null {
  if (node.extraKeys !== "strip" || node.minProps !== undefined || node.maxProps !== undefined) {
    return null;
  }
  const side: "wire" | "domain" = mode === "decode" ? "wire" : "domain";
  const compileChild = mode === "decode" ? compileFastDecode : compileFastEncode;
  const props = node.props;
  if (skipKey !== undefined && !isSafePlainKey(skipKey)) return null;

  let allReqNoDefault = true;
  let hasReqCallback = false;
  const ownKeys: string[] = skipKey !== undefined ? [skipKey] : [];
  const fns: (CodecFn | null)[] = new Array<CodecFn | null>(props.length);
  const kinds: number[] = new Array<number>(props.length); // 0=req, 1=opt, 2=default, 3=skipKey

  for (let i = 0; i < props.length; i++) {
    const p = props[i]!;
    if (p.key === skipKey) {
      kinds[i] = 3;
      fns[i] = null;
      allReqNoDefault = false;
      continue;
    }
    if (!isSafePlainKey(p.key)) return null;
    const defaulted = hasPropertyDefault(p.schema);
    if (mode === "decode" && defaulted) {
      const fn = compileChild(p.schema);
      if (fn === null) return null;
      kinds[i] = 2;
      fns[i] = fn;
      allReqNoDefault = false;
    } else if (!p.optional || defaulted) {
      if (canAcceptUndefined(p.schema, side)) return null;
      const fn = compileChild(p.schema);
      if (fn === null) return null;
      kinds[i] = 0;
      fns[i] = fn;
      ownKeys.push(p.key);
      if (containsUserCallback(p.schema)) hasReqCallback = true;
    } else {
      if (canAcceptUndefined(p.schema, side)) return null;
      const fn = compileChild(p.schema);
      if (fn === null) return null;
      kinds[i] = 1;
      fns[i] = fn;
      allReqNoDefault = false;
    }
  }

  const checkOwnAll = (o: Record<string, unknown>): boolean => {
    if (Object.getPrototypeOf(o) === null) return true;
    for (let i = 0; i < ownKeys.length; i++) {
      if (!Object.hasOwn(o, ownKeys[i]!)) return false;
    }
    return true;
  };

  if (!hasReqCallback && allReqNoDefault && props.length === 4) {
    const k0 = props[0]!.key,
      k1 = props[1]!.key,
      k2 = props[2]!.key,
      k3 = props[3]!.key;
    const f0 = fns[0]!,
      f1 = fns[1]!,
      f2 = fns[2]!,
      f3 = fns[3]!;
    return (v: unknown): unknown => {
      if (typeof v !== "object" || v === null) return REF_FAIL;
      const o = v as Record<string, unknown>;
      const d0 = f0(o[k0]);
      if (d0 === REF_FAIL) return REF_FAIL;
      const d1 = f1(o[k1]);
      if (d1 === REF_FAIL) return REF_FAIL;
      const d2 = f2(o[k2]);
      if (d2 === REF_FAIL) return REF_FAIL;
      const d3 = f3(o[k3]);
      if (d3 === REF_FAIL) return REF_FAIL;
      if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return REF_FAIL;
      if (Array.isArray(o)) return REF_FAIL;
      const out: Record<string, unknown> = {};
      out[k0] = d0;
      out[k1] = d1;
      out[k2] = d2;
      out[k3] = d3;
      return out;
    };
  }

  if (!hasReqCallback && props.length === 3 && kinds[0] === 3 && kinds[1] === 0 && kinds[2] === 0) {
    const k0 = props[0]!.key,
      k1 = props[1]!.key,
      k2 = props[2]!.key;
    const f1 = fns[1]!,
      f2 = fns[2]!;
    return (v: unknown): unknown => {
      if (typeof v !== "object" || v === null) return REF_FAIL;
      const o = v as Record<string, unknown>;
      const d1 = f1(o[k1]);
      if (d1 === REF_FAIL) return REF_FAIL;
      const d2 = f2(o[k2]);
      if (d2 === REF_FAIL) return REF_FAIL;
      if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return REF_FAIL;
      if (Array.isArray(o)) return REF_FAIL;
      const out: Record<string, unknown> = {};
      out[k0] = o[k0];
      out[k1] = d1;
      out[k2] = d2;
      return out;
    };
  }

  const keys = props.map((p) => p.key);
  const n = props.length;
  return (v: unknown): unknown => {
    if (typeof v !== "object" || v === null) return REF_FAIL;
    const o = v as Record<string, unknown>;
    const plain = Object.getPrototypeOf(o) === Object.prototype;
    if (!plain && ownKeys.length > 0 && !checkOwnAll(o)) return REF_FAIL;
    if (Array.isArray(o)) return REF_FAIL;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
      const k = keys[i]!;
      const kind = kinds[i]!;
      if (kind === 3) {
        out[k] = o[k];
      } else if (kind === 0) {
        const raw = o[k];
        if (raw === undefined) return REF_FAIL;
        const d = fns[i]!(raw);
        if (d === REF_FAIL) return REF_FAIL;
        out[k] = d;
      } else if (kind === 2) {
        const raw = plain || Object.hasOwn(o, k) ? o[k] : undefined;
        const d = fns[i]!(raw);
        if (d === REF_FAIL) return REF_FAIL;
        out[k] = d;
      } else {
        if (plain) {
          const raw = o[k];
          if (raw !== undefined) {
            const d = fns[i]!(raw);
            if (d === REF_FAIL) return REF_FAIL;
            out[k] = d;
          } else if (k in o) {
            return REF_FAIL;
          }
        } else if (Object.hasOwn(o, k)) {
          const d = fns[i]!(o[k]);
          if (d === REF_FAIL) return REF_FAIL;
          out[k] = d;
        }
      }
    }
    return out;
  };
}

function compileDiscriminatedUnionConversion(
  node: UnionNode,
  mode: "decode" | "encode",
): CodecFn | null {
  const disc = unionDiscriminator(node);
  if (disc === undefined || !isSafePlainKey(disc.key)) return null;
  const key = disc.key;
  const branches = new Map<unknown, CodecFn>();
  for (let i = 0; i < disc.cases.length; i++) {
    const c = disc.cases[i]!;
    const objNode = objectBranch(node.options[c.branchIndex]!);
    if (objNode === undefined) return null;
    const fn = compileObjectConversion(objNode, mode, key);
    if (fn === null) return null;
    branches.set(c.value, fn);
  }
  return (v: unknown): unknown => {
    if (typeof v !== "object" || v === null) return REF_FAIL;
    const o = v as Record<string, unknown>;
    const fn = branches.get(o[key]);
    return fn !== undefined ? fn(o) : REF_FAIL;
  };
}

export function compileFastStringify(node: IRNode): StrFn | null {
  const cached = strCache.get(node);
  if (cached !== undefined) return cached;
  strCache.set(node, null);
  const fn = buildFastStringify(node);
  strCache.set(node, fn);
  return fn;
}

function buildFastStringify(node: IRNode): StrFn | null {
  switch (node.kind) {
    case "string":
      return node.format !== undefined && ESCAPE_FREE_FORMATS.has(node.format)
        ? (v) => '"' + (v as string) + '"'
        : (v) => escStr(v as string);
    case "number":
      return node.finite
        ? (v) => "" + (v as number)
        : (v) => (Number.isFinite(v) ? "" + (v as number) : "null");
    case "boolean":
      return (v) => (v ? "true" : "false");
    case "null":
    case "undefined":
      return () => "null";
    case "enum": {
      if (node.values.every((x) => typeof x === "string")) {
        return node.values.every(isJsonSafeString)
          ? (v) => '"' + (v as string) + '"'
          : (v) => escStr(v as string);
      }
      if (node.values.every((x) => typeof x === "number" && Number.isFinite(x))) {
        return (v) => "" + (v as number);
      }
      return null;
    }
    case "literal":
      if (typeof node.value === "bigint") return null;
      {
        const s = JSON.stringify(node.value);
        return () => s;
      }
    case "optional":
    case "readonly":
    case "refine":
      return compileFastStringify(node.inner);
    case "codec":
      if (node.builtin === "intString" || node.builtin === "numberString") {
        return (v) => '"' + (v as number) + '"';
      }
      if (node.builtin === "isoDateTime") {
        return (v) => '"' + (v as Date).toISOString() + '"';
      }
      if (node.builtin === "isoDate") {
        return (v) => '"' + (v as Date).toISOString().slice(0, 10) + '"';
      }
      if (node.builtin === "bigintString") {
        return (v) => '"' + (v as bigint).toString() + '"';
      }
      return null;
    case "object": {
      if (node.extraKeys === "passthrough") return null;
      const props = node.props;
      if (props.length === 0) return () => "{}";
      const isFixed = (p: ObjectNode["props"][number]) =>
        (!p.optional || hasPropertyDefault(p.schema)) && !canAcceptUndefined(p.schema, "domain");
      let fixed = 0;
      while (fixed < props.length && isFixed(props[fixed]!)) fixed++;
      if (fixed === 0) return null;
      const fns: StrFn[] = [];
      const keys: string[] = [];
      const prefixes: string[] = [];
      for (let i = 0; i < props.length; i++) {
        const p = props[i]!;
        if (i >= fixed && (!isSafePlainKey(p.key) || canAcceptUndefined(p.schema, "domain")))
          return null;
        const fn = compileFastStringify(p.schema);
        if (fn === null) return null;
        fns.push(fn);
        keys.push(p.key);
        prefixes.push(`${i === 0 ? "{" : ","}${JSON.stringify(p.key)}:`);
      }
      if (fixed === props.length) {
        if (fixed === 5) {
          const [k0, k1, k2, k3, k4] = keys as [string, string, string, string, string];
          const [p0, p1, p2, p3, p4] = prefixes as [string, string, string, string, string];
          const [f0, f1, f2, f3, f4] = fns as [StrFn, StrFn, StrFn, StrFn, StrFn];
          return (v) => {
            const o = v as Record<string, unknown>;
            return (
              p0 +
              f0(o[k0]) +
              p1 +
              f1(o[k1]) +
              p2 +
              f2(o[k2]) +
              p3 +
              f3(o[k3]) +
              p4 +
              f4(o[k4]) +
              "}"
            );
          };
        }
        return (v) => {
          const o = v as Record<string, unknown>;
          let s = prefixes[0]! + fns[0]!(o[keys[0]!]);
          for (let i = 1; i < fixed; i++) s += prefixes[i]! + fns[i]!(o[keys[i]!]);
          return s + "}";
        };
      }
      const total = props.length;
      return (v) => {
        const o = v as Record<string, unknown>;
        let s = prefixes[0]! + fns[0]!(o[keys[0]!]);
        for (let i = 1; i < fixed; i++) s += prefixes[i]! + fns[i]!(o[keys[i]!]);
        for (let i = fixed; i < total; i++) {
          const k = keys[i]!;
          const val = o[k];
          if (
            val !== undefined &&
            (Object.getPrototypeOf(o) === Object.prototype || Object.hasOwn(o, k))
          ) {
            s += prefixes[i]! + fns[i]!(val);
          }
        }
        return s + "}";
      };
    }
    case "array": {
      const row = node.item;
      if (
        typeof Bun !== "undefined" &&
        row.kind === "object" &&
        row.extraKeys !== "passthrough" &&
        row.props.length === 5 &&
        row.props.every(
          (p) =>
            !p.optional &&
            !/^\d+$/.test(p.key) &&
            ["string", "number", "boolean", "enum", "null"].includes(p.schema.kind),
        )
      ) {
        const [k0, k1, k2, k3, k4] = row.props.map((p) => p.key) as [
          string,
          string,
          string,
          string,
          string,
        ];
        return (v) => {
          const arr = v as readonly Record<string, unknown>[];
          const len = arr.length;
          const projected = new Array<unknown>(len);
          for (let i = 0; i < len; i++) {
            const r = arr[i]!;
            projected[i] = { [k0]: r[k0], [k1]: r[k1], [k2]: r[k2], [k3]: r[k3], [k4]: r[k4] };
          }
          return JSON.stringify(projected);
        };
      }
      const itemStr = compileFastStringify(node.item);
      if (itemStr === null) return null;
      return (v) => {
        const arr = v as readonly unknown[];
        const len = arr.length;
        let s = "[";
        for (let i = 0; i < len; i++) {
          s += (i ? "," : "") + itemStr(arr[i]);
        }
        return s + "]";
      };
    }
    default:
      return null;
  }
}
