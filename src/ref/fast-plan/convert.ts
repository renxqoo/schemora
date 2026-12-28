import type { IRNode, ObjectNode, UnionNode } from "../../ir/ast.ts";
import { isCustomWireBuiltin } from "../../ir/builtin-codecs.ts";
import { objectBranch, unionDiscriminator } from "../../ir/discriminator.ts";
import { canReturnSameRef, isGuaranteedStringOutput, isSafePlainKey } from "../../ir/properties.ts";
import { shareUnchanged, testPredicate } from "../../runtime/helpers.ts";
import { compileFastIs } from "./is.ts";
import { type CodecFn, makeCheckOwnAll, planObjectProps, PropKind, REF_FAIL } from "./shared.ts";

export type Direction = "decode" | "encode";

const decCache = new WeakMap<IRNode, CodecFn | null>();
const encCache = new WeakMap<IRNode, CodecFn | null>();

export function compileFastDecode(node: IRNode): CodecFn | null {
  return compileConversion(node, "decode");
}

export function compileFastEncode(node: IRNode): CodecFn | null {
  return compileConversion(node, "encode");
}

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
    // Pure identity leaf nodes safely delegate validation to compileFastIs.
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
    case "enum": {
      const guard = compileFastIs(node);
      return guard === null ? null : (v) => (guard(v) ? v : REF_FAIL);
    }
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
      if (node.builtin === undefined || isCustomWireBuiltin(node.builtin)) {
        return null;
      }
      const first = child(mode === "decode" ? node.wire : node.domain);
      const last = child(mode === "decode" ? node.domain : node.wire);
      if (first === null || last === null) return null;
      const convert = node[mode];
      if (mode === "decode" && node.builtin === "bigintString") {
        return (v) => {
          const d = first(v);
          if (d === REF_FAIL) return REF_FAIL;
          try {
            return last(convert(d));
          } catch {
            return REF_FAIL;
          }
        };
      }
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
      const guaranteedStr = isGuaranteedStringOutput(node.inner);
      return (v) => {
        const d = inner(v);
        if (d === REF_FAIL || (!guaranteedStr && typeof d !== "string")) return REF_FAIL;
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

export function compileObjectConversion(
  node: ObjectNode,
  mode: Direction,
  skipKey?: string,
): CodecFn | null {
  if (node.extraKeys !== "strip" || node.minProps !== undefined || node.maxProps !== undefined) {
    return null;
  }
  const plan = planObjectProps(node, mode, skipKey);
  if (plan === null) return null;

  const compileChild = mode === "decode" ? compileFastDecode : compileFastEncode;
  const { entries, ownKeys, hasCallback, allRequired, skipIndex } = plan;
  const n = entries.length;
  const keys = new Array<string>(n);
  const kinds = new Array<number>(n);
  const fns = new Array<CodecFn | null>(n);

  for (let i = 0; i < n; i++) {
    const e = entries[i]!;
    keys[i] = e.key;
    kinds[i] = e.kind;
    if (e.kind === PropKind.SKIP_KEY) {
      fns[i] = null;
      continue;
    }
    const fn = compileChild(e.schema);
    if (fn === null) return null;
    fns[i] = fn;
  }

  const checkOwnAll = makeCheckOwnAll(ownKeys);

  // Compact path for all-required objects with no defaults, optionals, or user callbacks.
  if (!hasCallback && allRequired) {
    if (skipKey !== undefined) {
      return (v: unknown): unknown => {
        const o = v as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (let i = 0; i < n; i++) {
          const k = keys[i]!;
          if (i === skipIndex) {
            out[k] = o[k];
          } else {
            const d = fns[i]!(o[k]);
            if (d === REF_FAIL) return REF_FAIL;
            out[k] = d;
          }
        }
        if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return REF_FAIL;
        if (Array.isArray(o)) return REF_FAIL;
        return out;
      };
    }
    return (v: unknown): unknown => {
      if (typeof v !== "object" || v === null) return REF_FAIL;
      const o = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) {
        const k = keys[i]!;
        const d = fns[i]!(o[k]);
        if (d === REF_FAIL) return REF_FAIL;
        out[k] = d;
      }
      if (Object.getPrototypeOf(o) !== Object.prototype && !checkOwnAll(o)) return REF_FAIL;
      if (Array.isArray(o)) return REF_FAIL;
      return out;
    };
  }

  const convertGeneral = (o: Record<string, unknown>): unknown => {
    const plain = Object.getPrototypeOf(o) === Object.prototype;
    if (
      skipKey !== undefined &&
      !plain &&
      Object.getPrototypeOf(o) !== null &&
      !Object.hasOwn(o, skipKey)
    ) {
      return REF_FAIL;
    }
    if (Array.isArray(o)) return REF_FAIL;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
      const k = keys[i]!;
      const kind = kinds[i]!;
      if (kind === PropKind.SKIP_KEY) {
        out[k] = o[k];
      } else if (kind === PropKind.REQUIRED) {
        if (!plain && !Object.hasOwn(o, k)) return REF_FAIL;
        const raw = o[k];
        if (raw === undefined) return REF_FAIL;
        const d = fns[i]!(raw);
        if (d === REF_FAIL) return REF_FAIL;
        out[k] = d;
      } else if (kind === PropKind.DEFAULT) {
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

  return skipKey !== undefined
    ? (v: unknown): unknown => convertGeneral(v as Record<string, unknown>)
    : (v: unknown): unknown =>
        typeof v === "object" && v !== null
          ? convertGeneral(v as Record<string, unknown>)
          : REF_FAIL;
}

export function compileDiscriminatedUnionConversion(
  node: UnionNode,
  mode: Direction,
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
