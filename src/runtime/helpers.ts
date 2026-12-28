import type { Issue, PathSegment, Result } from "../core/result.ts";

// Shared zero-eval runtime helpers used by both Reference Interpreter and AOT-generated code.

export function isJsonSafeString(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return false;
    }
  }
  return true;
}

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

export function setSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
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

export { matchesMime } from "../ir/mime.ts";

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
