import type { NumberNode } from "./nodes.ts";

function toExactDecimal(n: number): { readonly sig: bigint; readonly exp: number } {
  const s = Math.abs(n).toExponential();
  const eIdx = s.indexOf("e");
  const mantissa = s.slice(0, eIdx);
  let exp = Number(s.slice(eIdx + 1));
  const dotIdx = mantissa.indexOf(".");
  let digits: string;
  if (dotIdx === -1) {
    digits = mantissa;
  } else {
    digits = mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
    exp -= mantissa.length - dotIdx - 1;
  }
  // Trim trailing zeros for minimal BigInt magnitude
  let end = digits.length;
  while (end > 1 && digits.charCodeAt(end - 1) === 48) {
    end--;
    exp++;
  }
  return { sig: BigInt(digits.slice(0, end)), exp };
}

function modPow10(exp: number, mod: bigint): bigint {
  let result = 1n % mod;
  let base = 10n % mod;
  let e = exp;
  while (e > 0) {
    if ((e & 1) === 1) result = (result * base) % mod;
    base = (base * base) % mod;
    e >>>= 1;
  }
  return result;
}

/**
 * Exact finite decimal multipleOf check (zero false positives on 8.75000000000001 / 0.25 or 1e-20 / 1,
 * handles 0.3 / 0.1 accurately, and never overflows on 1e308 / 1e-308).
 */
export function checkMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;
  if (value === 0) return true;
  if (Number.isInteger(divisor)) {
    if (!Number.isInteger(value)) return false;
    if (Number.isSafeInteger(value)) return value % divisor === 0;
  }
  const a = toExactDecimal(value);
  const b = toExactDecimal(divisor);
  const diff = a.exp - b.exp;
  // Both significands have had every trailing zero removed. For diff < 0
  // divisibility would require the nonzero numerator to end in at least one zero.
  return diff >= 0 && ((a.sig % b.sig) * modPow10(diff, b.sig)) % b.sig === 0n;
}

export function acceptsNumber(node: NumberNode, value: unknown): value is number {
  if (typeof value !== "number" || Number.isNaN(value)) return false;
  if (node.finite && !Number.isFinite(value)) return false;
  if (node.safeInt ? !Number.isSafeInteger(value) : node.int && !Number.isInteger(value))
    return false;
  if (node.min !== undefined && value < node.min) return false;
  if (node.max !== undefined && value > node.max) return false;
  if (node.exclusiveMin !== undefined && value <= node.exclusiveMin) return false;
  if (node.exclusiveMax !== undefined && value >= node.exclusiveMax) return false;
  return node.multipleOf === undefined || checkMultipleOf(value, node.multipleOf);
}
