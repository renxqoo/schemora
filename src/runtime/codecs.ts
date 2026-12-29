// Tiny zero-dependency runtime helpers for built-in coercion codecs.
// Shared identically between `src/codecs/core.ts` (ref interpreter) and `schemora/runtime` (AOT codegen).

const TRUE_STRINGS = new Set(["true", "1", "yes", "on"]);
const FALSE_STRINGS = new Set(["false", "0", "no", "off"]);
const BIGINT_STR_RE = /^-?\d+$/;

export function isStringBoolWire(v: unknown): v is string | boolean {
  if (typeof v === "boolean") return true;
  if (typeof v !== "string") return false;
  const low = v.trim().toLowerCase();
  return TRUE_STRINGS.has(low) || FALSE_STRINGS.has(low);
}

export function decodeStringBool(wire: string | boolean): boolean {
  return typeof wire === "boolean" ? wire : TRUE_STRINGS.has(wire.trim().toLowerCase());
}

export function isCoerceBoolWire(v: unknown): v is boolean | number | string {
  if (typeof v === "boolean") return true;
  if (v === 0 || v === 1) return true;
  return isStringBoolWire(v);
}

export function decodeCoerceBool(wire: boolean | number | string): boolean {
  if (typeof wire === "boolean") return wire;
  if (typeof wire === "number") return wire === 1;
  return TRUE_STRINGS.has(wire.trim().toLowerCase());
}

export function isCoerceNumberWire(v: unknown): v is number | string {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "string") return false;
  const trimmed = v.trim();
  if (trimmed.length === 0) return false;
  return Number.isFinite(Number(trimmed));
}

export function decodeCoerceNumber(wire: number | string): number {
  return typeof wire === "number" ? wire : Number(wire.trim());
}

export function isCoerceIntWire(v: unknown): v is number | string {
  if (typeof v === "number") return Number.isInteger(v);
  if (typeof v !== "string") return false;
  const trimmed = v.trim();
  if (trimmed.length === 0) return false;
  return Number.isInteger(Number(trimmed));
}

export function isCoerceBigIntWire(v: unknown): v is bigint | number | string {
  if (typeof v === "bigint") return true;
  if (typeof v === "number") return Number.isInteger(v);
  if (typeof v !== "string") return false;
  return BIGINT_STR_RE.test(v.trim());
}

export function decodeCoerceBigInt(wire: bigint | number | string): bigint {
  return typeof wire === "bigint" ? wire : BigInt(typeof wire === "number" ? wire : wire.trim());
}

export function isCoerceDateWire(v: unknown): v is Date | number | string {
  if (v instanceof Date) {
    try {
      return !Number.isNaN(Date.prototype.getTime.call(v));
    } catch {
      return false;
    }
  }
  if (typeof v === "number") return Number.isFinite(v) && !Number.isNaN(new Date(v).getTime());
  if (typeof v !== "string") return false;
  const trimmed = v.trim();
  if (trimmed.length === 0) return false;
  return !Number.isNaN(new Date(trimmed).getTime());
}

export function decodeCoerceDate(wire: Date | number | string): Date {
  return wire instanceof Date
    ? new Date(wire.getTime())
    : new Date(typeof wire === "string" ? wire.trim() : wire);
}

export function isCoerceStringWire(v: unknown): v is string | number | boolean | bigint {
  return (
    typeof v === "string" ||
    (typeof v === "number" && Number.isFinite(v)) ||
    typeof v === "boolean" ||
    typeof v === "bigint"
  );
}

export function isJsonStringWire(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
}
