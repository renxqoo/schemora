import type { Issue, PathSegment } from "../core/result.ts";
import { setSafeProp } from "../core/utils.ts";

const ARRAY_INDEX_RE = /^(0|[1-9][0-9]*)$/;

// An explicit stack lets untyped data be much deeper than the JS call stack.
// Only active ancestor pairs break cycles. A failed unordered candidate must
// never make the next Set or Map comparison succeed.
type Comparison = Generator<[unknown, unknown], boolean, boolean>;

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const active = new WeakMap<object, Set<object>>();
  const stack: { it: Comparison; pairs: Set<object>; right: object }[] = [];
  let equal = false;
  for (;;) {
    if (a === b || (Number.isNaN(a) && Number.isNaN(b))) equal = true;
    else if (a === null || b === null || typeof a !== "object" || typeof b !== "object")
      equal = false;
    else {
      let pairs = active.get(a);
      if (!pairs) active.set(a, (pairs = new Set()));
      if (pairs.has(b)) equal = true;
      else {
        pairs.add(b);
        stack.push({ it: compareObjects(a, b), pairs, right: b });
      }
    }
    for (;;) {
      const frame = stack[stack.length - 1];
      if (!frame) return equal;
      const step = frame.it.next(equal);
      if (!step.done) {
        [a, b] = step.value;
        break;
      }
      equal = step.value;
      frame.pairs.delete(frame.right);
      stack.pop();
    }
  }
}

function* compareObjects(a: object, b: object): Comparison {
  const isArrA = Array.isArray(a);
  const isArrB = Array.isArray(b);
  if (isArrA || isArrB) {
    if (isArrA !== isArrB) return false;
    const arrA = a as readonly unknown[];
    const arrB = b as readonly unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++) {
      if (!(yield [arrA[i], arrB[i]])) return false;
    }
    return true;
  }

  if (a instanceof Date || b instanceof Date) {
    if (!(a instanceof Date) || !(b instanceof Date)) return false;
    const ta = a.getTime();
    const tb = b.getTime();
    return ta === tb || (Number.isNaN(ta) && Number.isNaN(tb));
  }

  if (a instanceof RegExp || b instanceof RegExp) {
    if (!(a instanceof RegExp) || !(b instanceof RegExp)) return false;
    return a.source === b.source && a.flags === b.flags;
  }

  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (a.byteLength !== b.byteLength) return false;
    if (a instanceof Uint8Array && b instanceof Uint8Array) {
      for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }
    if (a instanceof DataView && b instanceof DataView) {
      for (let i = 0; i < a.byteLength; i++) {
        if (a.getUint8(i) !== b.getUint8(i)) return false;
      }
      return true;
    }
    const ta = a as unknown as ArrayLike<number | bigint>;
    const tb = b as unknown as ArrayLike<number | bigint>;
    if (ta.length !== tb.length) return false;
    for (let i = 0; i < ta.length; i++) {
      const va = ta[i];
      const vb = tb[i];
      if (va !== vb && !(Number.isNaN(va) && Number.isNaN(vb))) return false;
    }
    return true;
  }

  if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
    if (!(a instanceof ArrayBuffer) || !(b instanceof ArrayBuffer)) return false;
    if (a.byteLength !== b.byteLength) return false;
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    for (let i = 0; i < va.byteLength; i++) {
      if (va[i] !== vb[i]) return false;
    }
    return true;
  }

  if (
    typeof SharedArrayBuffer === "function" &&
    (a instanceof SharedArrayBuffer || b instanceof SharedArrayBuffer)
  ) {
    if (!(a instanceof SharedArrayBuffer) || !(b instanceof SharedArrayBuffer)) return false;
    if (a.byteLength !== b.byteLength) return false;
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    for (let i = 0; i < va.byteLength; i++) {
      if (va[i] !== vb[i]) return false;
    }
    return true;
  }

  if (typeof Blob === "function" && (a instanceof Blob || b instanceof Blob)) {
    return a === b;
  }

  if (typeof URL === "function" && (a instanceof URL || b instanceof URL)) {
    return a instanceof URL && b instanceof URL && a.href === b.href;
  }

  if (
    typeof URLSearchParams === "function" &&
    (a instanceof URLSearchParams || b instanceof URLSearchParams)
  ) {
    return (
      a instanceof URLSearchParams && b instanceof URLSearchParams && a.toString() === b.toString()
    );
  }

  if (a instanceof Error || b instanceof Error) {
    if (!(a instanceof Error) || !(b instanceof Error)) return false;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (a.name !== b.name || a.message !== b.message) return false;
    const hasCauseA = Object.hasOwn(a, "cause");
    const hasCauseB = Object.hasOwn(b, "cause");
    if (hasCauseA !== hasCauseB) return false;
    if (hasCauseA && !(yield [a.cause, b.cause])) return false;
    if (
      typeof AggregateError === "function" &&
      (a instanceof AggregateError || b instanceof AggregateError)
    ) {
      if (!(a instanceof AggregateError) || !(b instanceof AggregateError)) return false;
      if (!(yield [a.errors, b.errors])) return false;
    }
  }

  if (a instanceof Number || b instanceof Number) {
    if (!(a instanceof Number) || !(b instanceof Number)) return false;
    const va = a.valueOf();
    const vb = b.valueOf();
    if (va !== vb && !(Number.isNaN(va) && Number.isNaN(vb))) return false;
  } else if (a instanceof Boolean || b instanceof Boolean) {
    if (!(a instanceof Boolean) || !(b instanceof Boolean)) return false;
    if (a.valueOf() !== b.valueOf()) return false;
  } else if (a instanceof String || b instanceof String) {
    if (!(a instanceof String) || !(b instanceof String)) return false;
    if (a.valueOf() !== b.valueOf()) return false;
  } else if (a instanceof BigInt || b instanceof BigInt) {
    if (!(a instanceof BigInt) || !(b instanceof BigInt)) return false;
    if (a.valueOf() !== b.valueOf()) return false;
  } else if (a instanceof Symbol || b instanceof Symbol) {
    if (!(a instanceof Symbol) || !(b instanceof Symbol)) return false;
    if (a.valueOf() !== b.valueOf()) return false;
  }

  if (
    a instanceof WeakMap ||
    b instanceof WeakMap ||
    a instanceof WeakSet ||
    b instanceof WeakSet ||
    a instanceof Promise ||
    b instanceof Promise
  ) {
    return a === b;
  }

  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set)) return false;
    if (a.size !== b.size) return false;
    const bVals = [...b.values()];
    const matched = new Array<boolean>(bVals.length).fill(false);
    for (const av of a.values()) {
      let found = false;
      for (let i = 0; i < bVals.length; i++) {
        if (!matched[i] && (yield [av, bVals[i]])) {
          matched[i] = true;
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map)) return false;
    if (a.size !== b.size) return false;
    const bEntries = [...b.entries()];
    const matched = new Array<boolean>(bEntries.length).fill(false);
    for (const [ak, av] of a.entries()) {
      let found = false;
      for (let i = 0; i < bEntries.length; i++) {
        if (!matched[i] && (yield [ak, bEntries[i]![0]]) && (yield [av, bEntries[i]![1]])) {
          matched[i] = true;
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  const plainA = isPlainObject(a);
  const plainB = isPlainObject(b);
  if (plainA !== plainB) return false;
  if (!plainA && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (!Object.prototype.propertyIsEnumerable.call(objB, k)) return false;
    if (!(yield [objA[k], objB[k]])) return false;
  }
  return true;
}

export function hasUniqueItems(arr: readonly unknown[]): boolean {
  const len = arr.length;
  if (len <= 1) return true;
  // Fast path: all primitives
  let allPrimitive = true;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (typeof item === "object" && item !== null) {
      allPrimitive = false;
      break;
    }
  }
  if (allPrimitive) {
    const seen = new Set<unknown>();
    for (let i = 0; i < len; i++) {
      const item = arr[i];
      if (seen.has(item)) return false;
      seen.add(item);
    }
    return true;
  }
  for (let i = 0; i < len; i++) {
    for (let j = i + 1; j < len; j++) {
      if (deepEqual(arr[i], arr[j])) return false;
    }
  }
  return true;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

type Merged = { ok: boolean; value: unknown };

// Traverse shared keys depth first without recursing or mutating the caller's path.
export function mergeIntersect(
  a: unknown,
  b: unknown,
  path: PathSegment[] = [],
  issues?: Issue[],
): Merged {
  type Row = Record<string, unknown>;
  type Frame = { keys: string[]; index: number; right: Row; out: Row; arrays: boolean };
  const stack: Frame[] = [];
  const prefix = path.slice();
  const result: Row = {};
  let parent = result,
    key = "value";
  let seen: WeakMap<object, WeakMap<object, Row>> | undefined;
  for (;;) {
    let value = a;
    if (!Object.is(a, b)) {
      const arrays = Array.isArray(a) && Array.isArray(b) && a.length === b.length;
      if (arrays || (isPlainObject(a) && isPlainObject(b))) {
        const left = a as Row,
          right = b as Row;
        seen ??= new WeakMap();
        let pairs = seen.get(left);
        if (!pairs) seen.set(left, (pairs = new WeakMap()));
        const prior = pairs.get(right);
        if (prior) value = prior;
        else {
          const out: Row = arrays ? (new Array((a as unknown[]).length) as unknown as Row) : {};
          pairs.set(right, out);
          for (const k of Object.keys(left)) setSafeProp(out, k, left[k]);
          stack.push({ keys: Object.keys(right), index: 0, right, out, arrays });
          value = out;
        }
      } else if (!(
        ((a instanceof Date && b instanceof Date) ||
          (a instanceof Map && b instanceof Map) ||
          (a instanceof Set && b instanceof Set) ||
          (a instanceof Uint8Array && b instanceof Uint8Array)) &&
        deepEqual(a, b)
      )) {
        issues?.push({ path: prefix, code: "custom", message: "Conflicting intersection results" });
        return { ok: false, value: undefined };
      }
    }
    setSafeProp(parent, key, value);
    for (;;) {
      const f = stack[stack.length - 1];
      if (!f) return { ok: true, value: result.value };
      if (f.index === f.keys.length) {
        stack.pop();
        continue;
      }
      key = f.keys[f.index++]!;
      parent = f.out;
      b = f.right[key];
      if (!Object.hasOwn(parent, key)) {
        setSafeProp(parent, key, b);
        continue;
      }
      a = parent[key];
      prefix.length = path.length + stack.length - 1;
      prefix.push(f.arrays && ARRAY_INDEX_RE.test(key) ? Number(key) : key);
      break;
    }
  }
}

// Merge two projected JSON-wire payloads (used when stringifying non-encodable intersections
// so stripped fields never leak and sibling codecs still emit wire representations).
export function mergeJsonStrings(leftJson: string, rightJson: string): string {
  const merged = mergeIntersect(JSON.parse(leftJson), JSON.parse(rightJson));
  if (!merged.ok) throw new TypeError("Invalid intersection encoding");
  return JSON.stringify(merged.value) ?? "null";
}
