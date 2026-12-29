import type { Issue, PathSegment, Result } from "../core/result.ts";
import { isJsonSafeString } from "../core/utils.ts";

// Shared zero-eval runtime helpers used by both Reference Interpreter and AOT-generated code.

// Fast JSON string escaper: zero regex, fast ASCII scan, falls back to JSON.stringify only on special chars.
export function escStr(s: string): string {
  if (s.length > 256 || !isJsonSafeString(s)) return JSON.stringify(s);
  return '"' + s + '"';
}

const KEY_COLLISION = "Multiple record keys convert to the same key";

export function checkRecordKeyCount(
  before: number,
  after: number,
  path: readonly PathSegment[],
  issues: Issue[],
  min?: number,
  message?: string,
): boolean {
  if (before === after) return true;
  if (min !== undefined && after < min) {
    issues.push({
      path: [...path],
      code: "too_small",
      expected: `>= ${min} keys`,
      ...(message === undefined ? {} : { message }),
    });
  } else {
    issues.push({ path: [...path], code: "custom", message: KEY_COLLISION });
  }
  return false;
}

// JSON.parse accepts duplicate property names and silently discards earlier values.
export function claimRecordKey(seen: Set<string>, key: unknown): string {
  if (typeof key !== "string") throw new TypeError("Invalid record key encoding");
  if (seen.has(key)) throw new TypeError(KEY_COLLISION);
  seen.add(key);
  return key;
}

// Only share a container when the projection kept its own keys, their order
// and every child identity. Stripping and normalizing must never leak input.
export function shareUnchanged<T extends object>(input: T, projected: T): T {
  if (Array.isArray(input) && Array.isArray(projected)) {
    if (
      Object.getPrototypeOf(input) !== Array.prototype ||
      input.length !== projected.length ||
      Reflect.ownKeys(input).length !== projected.length + 1
    )
      return projected;
    for (let i = 0; i < projected.length; i++)
      if (!Object.hasOwn(input, i) || !Object.is(input[i], projected[i])) return projected;
  } else {
    if (Object.getPrototypeOf(input) !== Object.prototype) return projected;
    const keys = Object.keys(projected),
      before = Object.keys(input);
    if (keys.length !== before.length || Reflect.ownKeys(input).length !== before.length)
      return projected;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (key !== before[i] || !Object.is(input[key as keyof T], projected[key as keyof T]))
        return projected;
    }
  }
  return input;
}

export function stringifyJsonWire(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("Value cannot be represented as JSON");
  return escStr(text);
}

export function describeType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number" && Number.isNaN(v)) return "nan";
  return typeof v;
}

export function testPredicate(
  fn: (value: unknown, remainingDepth?: number) => unknown,
  value: unknown,
  remainingDepth?: number,
): boolean {
  try {
    return Boolean(remainingDepth === undefined ? fn(value) : fn(value, remainingDepth));
  } catch {
    return false;
  }
}

export function requireJsonText(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Expected a JSON string");
  return value;
}

export function checkedJson(serialize: () => string): Result<string> {
  try {
    const value = requireJsonText(serialize());
    JSON.parse(value);
    return { ok: true, value };
  } catch (err) {
    return {
      ok: false,
      issues: [
        {
          path: [],
          code: "not_encodable",
          message: err instanceof Error ? err.message : "JSON serialization failed",
        },
      ],
    };
  }
}

// Factories are user callbacks. The generated hot path needs only success or
// failure, while the interpreter and diagnostic replay retain the full path.
export function runFactory(
  factory: () => unknown,
  path?: readonly PathSegment[],
  issues?: Issue[],
) {
  try {
    return { ok: true, value: factory() };
  } catch (error) {
    issues?.push({
      path: path?.slice() ?? [],
      code: "custom",
      message: error instanceof Error ? error.message : "Fallback factory failed",
    });
    return { ok: false, value: undefined };
  }
}

function readProtoProp(proto: object, key: string, target: unknown): unknown {
  const desc = Object.getOwnPropertyDescriptor(proto, key);
  if (desc !== undefined && "get" in desc && typeof desc.get === "function") {
    return desc.get.call(target);
  }
  return (target as Record<string, unknown>)[key];
}

// Internal-slot brand checks so `Object.create(BuiltIn.prototype)` never throws
// uncaught TypeError or produces false positives on unconstrained schemas.
export function readDateTime(v: unknown): number {
  if (!(v instanceof Date)) return Number.NaN;
  try {
    return Date.prototype.getTime.call(v);
  } catch {
    return Number.NaN;
  }
}

export function isRealMap(v: unknown): v is Map<unknown, unknown> {
  if (!(v instanceof Map)) return false;
  try {
    Map.prototype.has.call(v, undefined);
    return true;
  } catch {
    return false;
  }
}

export function isRealSet(v: unknown): v is Set<unknown> {
  if (!(v instanceof Set)) return false;
  try {
    Set.prototype.has.call(v, undefined);
    return true;
  } catch {
    return false;
  }
}

export function isRealUint8Array(v: unknown): v is Uint8Array {
  if (!ArrayBuffer.isView(v) || !(v instanceof Uint8Array)) return false;
  const typedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype);
  if (typedArrayProto === null || typeof typedArrayProto !== "object") return true;
  try {
    return typeof readProtoProp(typedArrayProto, "byteLength", v) === "number";
  } catch {
    return false;
  }
}

export function isRealBlob(v: unknown): v is Blob {
  if (typeof Blob !== "function" || !(v instanceof Blob)) return false;
  try {
    return typeof readProtoProp(Blob.prototype, "size", v) === "number";
  } catch {
    return false;
  }
}

export function isRealFile(v: unknown): v is File {
  if (typeof File !== "function" || !(v instanceof File)) return false;
  try {
    return (
      typeof readProtoProp(Blob.prototype, "size", v) === "number" &&
      typeof readProtoProp(File.prototype, "name", v) === "string"
    );
  } catch {
    return false;
  }
}

export function toRecordKey(v: unknown): string | null {
  if (typeof v === "string") return v;
  try {
    return String(v);
  } catch {
    return null;
  }
}
