import type { IRNode, ObjectNode, UnionNode } from "../../ir/ast.ts";
import { objectBranch, unionDiscriminator } from "../../ir/discriminator.ts";
import { acceptsNumber } from "../../ir/predicates.ts";
import { acceptsString } from "../../ir/template-match.ts";
import { isSafePlainKey } from "../../ir/properties.ts";
import { testPredicate } from "../../runtime/helpers.ts";
import { matchesMime } from "../../runtime/mime.ts";
import {
  type GuardFn,
  makeCheckOwnAll,
  planObjectProps,
  PropKind,
  type PropKindValue,
} from "./shared.ts";

const isCache = new WeakMap<IRNode, GuardFn | null>();

export function compileFastIs(node: IRNode): GuardFn | null {
  const cached = isCache.get(node);
  if (cached !== undefined) return cached;
  isCache.set(node, null);
  const fn = buildFastIs(node);
  isCache.set(node, fn);
  return fn;
}

export function compileObjectIs(node: ObjectNode, skipKey?: string): GuardFn | null {
  if (node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined) {
    return null;
  }
  const plan = planObjectProps(node, "is", skipKey);
  if (plan === null) return null;

  const { entries, ownKeys, hasCallback } = plan;
  const compiledFns: (GuardFn | null)[] = new Array<GuardFn | null>(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.kind === PropKind.SKIP_KEY) {
      compiledFns[i] = null;
      continue;
    }
    const fn = compileFastIs(e.schema);
    if (fn === null) return null;
    compiledFns[i] = fn;
  }

  const skipType = skipKey !== undefined;

  // Preserve declaration order when any required or optional field has user callbacks,
  // and verify object/array/discriminator ownness before running any callback.
  if (hasCallback) {
    const keys: string[] = [];
    const kinds: PropKindValue[] = [];
    const fns: GuardFn[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.kind === PropKind.SKIP_KEY) continue;
      keys.push(e.key);
      kinds.push(e.kind);
      fns.push(compiledFns[i]!);
    }
    const len = keys.length;
    const checkCallbackObj = (o: Record<string, unknown>): boolean => {
      const plain = Object.getPrototypeOf(o) === Object.prototype;
      if (
        skipKey !== undefined &&
        !plain &&
        Object.getPrototypeOf(o) !== null &&
        !Object.hasOwn(o, skipKey)
      ) {
        return false;
      }
      if (Array.isArray(o)) return false;
      for (let i = 0; i < len; i++) {
        const k = keys[i]!;
        if (kinds[i] === PropKind.REQUIRED) {
          if (plain) {
            const val = o[k];
            if (val === undefined || !fns[i]!(val)) return false;
          } else if (!Object.hasOwn(o, k) || !fns[i]!(o[k])) {
            return false;
          }
        } else if (plain) {
          const val = o[k];
          if (val !== undefined) {
            if (!fns[i]!(val)) return false;
          } else if (k in o) {
            return false;
          }
        } else if (Object.hasOwn(o, k)) {
          if (!fns[i]!(o[k])) return false;
        }
      }
      return true;
    };
    return skipType
      ? (v: unknown): boolean => checkCallbackObj(v as Record<string, unknown>)
      : (v: unknown): boolean =>
          typeof v === "object" && v !== null && checkCallbackObj(v as Record<string, unknown>);
  }

  const reqKeys: string[] = [];
  const reqFns: GuardFn[] = [];
  const optKeys: string[] = [];
  const optFns: GuardFn[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.kind === PropKind.REQUIRED) {
      reqKeys.push(e.key);
      reqFns.push(compiledFns[i]!);
    } else if (e.kind === PropKind.OPTIONAL) {
      optKeys.push(e.key);
      optFns.push(compiledFns[i]!);
    }
  }

  const checkOwnAll = makeCheckOwnAll(ownKeys);

  if (optKeys.length === 0) {
    const n = reqKeys.length;
    if (skipType) {
      return (v: unknown): boolean => {
        const o = v as Record<string, unknown>;
        for (let i = 0; i < n; i++) {
          if (!reqFns[i]!(o[reqKeys[i]!])) return false;
        }
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return false;
        return !Array.isArray(o);
      };
    }
    if (n === 0) {
      return (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
    }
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
  const checkMixed = (o: Record<string, unknown>): boolean => {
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
  return skipType
    ? (v: unknown): boolean => checkMixed(v as Record<string, unknown>)
    : (v: unknown): boolean =>
        typeof v === "object" && v !== null && checkMixed(v as Record<string, unknown>);
}

export function compileDiscriminatedUnionIs(node: UnionNode): GuardFn | null {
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
          return (v) => typeof v === "string" && !(v.length < min);
        }
        if (min === undefined && max !== undefined) {
          return (v) => typeof v === "string" && !(v.length > max);
        }
        if (min === max) return (v) => typeof v === "string" && v.length === min;
        return (v) => typeof v === "string" && !(v.length < min!) && !(v.length > max!);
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
            typeof v === "string" && !(v.length < min) && !(v.length > max) && fastRe.test(v);
        }
        if (min !== undefined) {
          return (v) => typeof v === "string" && !(v.length < min) && fastRe.test(v);
        }
        if (max !== undefined) {
          return (v) => typeof v === "string" && !(v.length > max) && fastRe.test(v);
        }
        return (v) => typeof v === "string" && fastRe.test(v);
      }
      return (v) => acceptsString(node, v);
    }
    case "number": {
      const { int, safeInt, min, max, exclusiveMin, exclusiveMax, multipleOf } = node;
      if (exclusiveMin === undefined && exclusiveMax === undefined && multipleOf === undefined) {
        if (safeInt) {
          if (min !== undefined && max !== undefined) {
            return (v) =>
              typeof v === "number" && Number.isSafeInteger(v) && !(v < min) && !(v > max);
          }
          if (min !== undefined) {
            return (v) => typeof v === "number" && Number.isSafeInteger(v) && !(v < min);
          }
          if (max !== undefined) {
            return (v) => typeof v === "number" && Number.isSafeInteger(v) && !(v > max);
          }
          return (v) => typeof v === "number" && Number.isSafeInteger(v);
        }
        if (int) {
          if (min !== undefined && max !== undefined) {
            return (v) => typeof v === "number" && Number.isInteger(v) && !(v < min) && !(v > max);
          }
          if (min !== undefined) {
            return (v) => typeof v === "number" && Number.isInteger(v) && !(v < min);
          }
          if (max !== undefined) {
            return (v) => typeof v === "number" && Number.isInteger(v) && !(v > max);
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
          !Number.isNaN(ms) &&
          (min === undefined || !(ms < min)) &&
          (max === undefined || !(ms > max))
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
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "instanceof":
    case "xor":
    case "conditional":
    case "intersection":
    case "lazy":
    case "custom":
      return null;
    default: {
      const _: never = node;
      void _;
      return null;
    }
  }
}
