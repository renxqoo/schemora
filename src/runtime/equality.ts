import type { Issue, PathSegment } from "../core/result.ts";
import { setSafeProp } from "../core/utils.ts";
import { isRealBlob, isRealMap, isRealSet, isRealUint8Array } from "./helpers.ts";

const ARRAY_INDEX_RE = /^(0|[1-9][0-9]*)$/;
const DETACHED_AB = Symbol("detached");
const NOT_BRAND = Symbol("not_brand");

function callProtoGetter(proto: object, key: string, target: object): unknown {
  const desc = Object.getOwnPropertyDescriptor(proto, key);
  if (desc !== undefined && "get" in desc && typeof desc.get === "function") {
    return desc.get.call(target);
  }
  return (target as Record<string, unknown>)[key];
}

function tryReadDate(v: object): number | typeof NOT_BRAND {
  if (!(v instanceof Date)) return NOT_BRAND;
  try {
    return Date.prototype.getTime.call(v);
  } catch {
    return NOT_BRAND;
  }
}

function tryReadRegExp(v: object): { readonly source: string; readonly flags: string } | null {
  if (!(v instanceof RegExp)) return null;
  try {
    return {
      source: String(callProtoGetter(RegExp.prototype, "source", v)),
      flags: String(callProtoGetter(RegExp.prototype, "flags", v)),
    };
  } catch {
    return null;
  }
}

function isArrayBufferDetached(buf: unknown): boolean {
  if (!(buf instanceof ArrayBuffer)) return false;
  try {
    const desc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached");
    if (desc !== undefined && "get" in desc && typeof desc.get === "function") {
      return Boolean(desc.get.call(buf));
    }
    return false;
  } catch {
    return true;
  }
}

type ViewInfo =
  | { readonly kind: "dataview"; readonly detached: boolean; readonly byteLength: number }
  | { readonly kind: "typed"; readonly detached: boolean; readonly byteLength: number };

function inspectView(v: ArrayBufferView): ViewInfo | null {
  try {
    const buf = callProtoGetter(DataView.prototype, "buffer", v);
    const detached = isArrayBufferDetached(buf);
    let byteLength = -1;
    if (!detached) {
      try {
        byteLength = callProtoGetter(DataView.prototype, "byteLength", v) as number;
      } catch {
        byteLength = -1;
      }
    }
    return { kind: "dataview", detached, byteLength };
  } catch {
    // Not a [[DataView]] internal slot; check %TypedArray%
  }
  const taProto: unknown = Object.getPrototypeOf(Uint8Array.prototype);
  if (taProto === null || typeof taProto !== "object") return null;
  try {
    const buf = callProtoGetter(taProto, "buffer", v);
    const detached = isArrayBufferDetached(buf);
    let byteLength = -1;
    if (!detached) {
      try {
        byteLength = callProtoGetter(taProto, "byteLength", v) as number;
      } catch {
        byteLength = -1;
      }
    }
    return { kind: "typed", detached, byteLength };
  } catch {
    return null;
  }
}

function tryReadArrayBuffer(v: object): Uint8Array | typeof DETACHED_AB | null {
  if (!(v instanceof ArrayBuffer)) return null;
  try {
    const desc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached");
    if (
      desc !== undefined &&
      "get" in desc &&
      typeof desc.get === "function" &&
      Boolean(desc.get.call(v))
    ) {
      return DETACHED_AB;
    }
    const len = callProtoGetter(ArrayBuffer.prototype, "byteLength", v) as number;
    return len === 0 ? new Uint8Array(0) : new Uint8Array(v);
  } catch {
    return null;
  }
}

function tryReadSharedArrayBuffer(v: object): Uint8Array | null {
  if (typeof SharedArrayBuffer !== "function" || !(v instanceof SharedArrayBuffer)) return null;
  try {
    const len = callProtoGetter(SharedArrayBuffer.prototype as object, "byteLength", v) as number;
    return len === 0 ? new Uint8Array(0) : new Uint8Array(v);
  } catch {
    return null;
  }
}

function tryReadUrlHref(v: object): string | null {
  if (typeof URL !== "function" || !(v instanceof URL)) return null;
  try {
    return String(callProtoGetter(URL.prototype, "href", v));
  } catch {
    return null;
  }
}

function tryReadSearchParams(v: object): string | null {
  if (typeof URLSearchParams !== "function" || !(v instanceof URLSearchParams)) return null;
  try {
    return URLSearchParams.prototype.toString.call(v);
  } catch {
    return null;
  }
}

function tryUnbox<T>(
  v: object,
  ctor: abstract new (...args: never[]) => object,
  read: (target: object) => T,
): T | typeof NOT_BRAND {
  if (!(v instanceof ctor)) return NOT_BRAND;
  try {
    return read(v);
  } catch {
    return NOT_BRAND;
  }
}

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

  const dateA = tryReadDate(a);
  const dateB = tryReadDate(b);
  if (dateA !== NOT_BRAND || dateB !== NOT_BRAND) {
    if (dateA === NOT_BRAND || dateB === NOT_BRAND) return false;
    return dateA === dateB || (Number.isNaN(dateA) && Number.isNaN(dateB));
  }

  const reA = tryReadRegExp(a);
  const reB = tryReadRegExp(b);
  if (reA !== null || reB !== null) {
    if (reA === null || reB === null) return false;
    return reA.source === reB.source && reA.flags === reB.flags;
  }

  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    const infoA = inspectView(a);
    const infoB = inspectView(b);
    if (infoA === null || infoB === null) return infoA === infoB;
    if (infoA.kind !== infoB.kind) return false;
    if (infoA.detached !== infoB.detached) return false;
    if (infoA.detached) return true;
    if (infoA.byteLength === -1 || infoB.byteLength === -1) {
      return infoA.byteLength === infoB.byteLength;
    }
    if (infoA.byteLength !== infoB.byteLength) return false;
    if (infoA.kind === "dataview") {
      for (let i = 0; i < infoA.byteLength; i++) {
        if (DataView.prototype.getUint8.call(a, i) !== DataView.prototype.getUint8.call(b, i)) {
          return false;
        }
      }
      return true;
    }
    if (a instanceof Uint8Array && b instanceof Uint8Array) {
      for (let i = 0; i < infoA.byteLength; i++) {
        if (a[i] !== b[i]) return false;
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

  const abA = tryReadArrayBuffer(a);
  const abB = tryReadArrayBuffer(b);
  if (abA !== null || abB !== null) {
    if (abA === null || abB === null) return false;
    if (abA === DETACHED_AB || abB === DETACHED_AB) return abA === abB;
    if (abA.byteLength !== abB.byteLength) return false;
    for (let i = 0; i < abA.byteLength; i++) {
      if (abA[i] !== abB[i]) return false;
    }
    return true;
  }

  const sabA = tryReadSharedArrayBuffer(a);
  const sabB = tryReadSharedArrayBuffer(b);
  if (sabA !== null || sabB !== null) {
    if (sabA === null || sabB === null) return false;
    if (sabA.byteLength !== sabB.byteLength) return false;
    for (let i = 0; i < sabA.byteLength; i++) {
      if (sabA[i] !== sabB[i]) return false;
    }
    return true;
  }

  if (isRealBlob(a) || isRealBlob(b)) {
    return a === b;
  }

  const urlA = tryReadUrlHref(a);
  const urlB = tryReadUrlHref(b);
  if (urlA !== null || urlB !== null) {
    return urlA !== null && urlB !== null && urlA === urlB;
  }

  const spA = tryReadSearchParams(a);
  const spB = tryReadSearchParams(b);
  if (spA !== null || spB !== null) {
    return spA !== null && spB !== null && spA === spB;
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

  const numA = tryUnbox(a, Number, (x) => Number.prototype.valueOf.call(x));
  const numB = tryUnbox(b, Number, (x) => Number.prototype.valueOf.call(x));
  if (numA !== NOT_BRAND || numB !== NOT_BRAND) {
    if (numA === NOT_BRAND || numB === NOT_BRAND) return false;
    if (numA !== numB && !(Number.isNaN(numA) && Number.isNaN(numB))) return false;
  } else {
    const boolA = tryUnbox(a, Boolean, (x) => Boolean.prototype.valueOf.call(x));
    const boolB = tryUnbox(b, Boolean, (x) => Boolean.prototype.valueOf.call(x));
    if (boolA !== NOT_BRAND || boolB !== NOT_BRAND) {
      if (boolA === NOT_BRAND || boolB === NOT_BRAND) return false;
      if (boolA !== boolB) return false;
    } else {
      const strA = tryUnbox(a, String, (x) => String.prototype.valueOf.call(x));
      const strB = tryUnbox(b, String, (x) => String.prototype.valueOf.call(x));
      if (strA !== NOT_BRAND || strB !== NOT_BRAND) {
        if (strA === NOT_BRAND || strB === NOT_BRAND) return false;
        if (strA !== strB) return false;
      } else {
        const biCtor = BigInt as unknown as abstract new (...args: never[]) => object;
        const biA = tryUnbox(a, biCtor, (x) => BigInt.prototype.valueOf.call(x));
        const biB = tryUnbox(b, biCtor, (x) => BigInt.prototype.valueOf.call(x));
        if (biA !== NOT_BRAND || biB !== NOT_BRAND) {
          if (biA === NOT_BRAND || biB === NOT_BRAND) return false;
          if (biA !== biB) return false;
        } else {
          const symCtor = Symbol as unknown as abstract new (...args: never[]) => object;
          const symA = tryUnbox(a, symCtor, (x) => Symbol.prototype.valueOf.call(x));
          const symB = tryUnbox(b, symCtor, (x) => Symbol.prototype.valueOf.call(x));
          if (symA !== NOT_BRAND || symB !== NOT_BRAND) {
            if (symA === NOT_BRAND || symB === NOT_BRAND) return false;
            if (symA !== symB) return false;
          }
        }
      }
    }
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

  const realSetA = isRealSet(a);
  const realSetB = isRealSet(b);
  if (realSetA || realSetB) {
    if (!realSetA || !realSetB) return false;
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

  const realMapA = isRealMap(a);
  const realMapB = isRealMap(b);
  if (realMapA || realMapB) {
    if (!realMapA || !realMapB) return false;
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
          if (arrays) {
            const len = (a as unknown[]).length;
            const outArr = new Array<unknown>(len);
            const out = outArr as unknown as Row;
            pairs.set(right, out);
            for (let i = 0; i < len; i++) outArr[i] = (a as unknown[])[i];
            for (const k of Object.keys(left)) {
              if (!ARRAY_INDEX_RE.test(k) || Number(k) >= len) setSafeProp(out, k, left[k]);
            }
            const rightKeys = new Array<string>(len);
            for (let i = 0; i < len; i++) rightKeys[i] = String(i);
            for (const k of Object.keys(right)) {
              if (!ARRAY_INDEX_RE.test(k) || Number(k) >= len) rightKeys.push(k);
            }
            stack.push({ keys: rightKeys, index: 0, right, out, arrays: true });
            value = out;
          } else {
            const out: Row = {};
            pairs.set(right, out);
            for (const k of Object.keys(left)) setSafeProp(out, k, left[k]);
            stack.push({ keys: Object.keys(right), index: 0, right, out, arrays: false });
            value = out;
          }
        }
      } else if (!(
        ((typeof a === "object" &&
          a !== null &&
          typeof b === "object" &&
          b !== null &&
          tryReadDate(a) !== NOT_BRAND &&
          tryReadDate(b) !== NOT_BRAND) ||
          (isRealMap(a) && isRealMap(b)) ||
          (isRealSet(a) && isRealSet(b)) ||
          (isRealUint8Array(a) && isRealUint8Array(b))) &&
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
