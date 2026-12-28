import type { SchemaChange } from "./types.ts";

export interface EffectiveBound {
  readonly value: number;
  readonly exclusive: boolean;
}

export function compareMinBound(
  before: number | bigint | undefined,
  after: number | bigint | undefined,
  path: string,
  label: string,
  out: SchemaChange[],
): void {
  if (before === after) return;
  if (after === undefined && before !== undefined) {
    out.push({
      severity: "safe",
      path,
      code: "relaxed_min",
      message: `Removed ${label} constraint (was ${String(before)})`,
    });
  } else if (before === undefined && after !== undefined) {
    out.push({
      severity: "breaking",
      path,
      code: "tightened_min",
      message: `Added ${label} constraint (${String(after)})`,
    });
  } else if (before !== undefined && after !== undefined) {
    if (after > before) {
      out.push({
        severity: "breaking",
        path,
        code: "tightened_min",
        message: `Tightened ${label} from ${String(before)} to ${String(after)}`,
      });
    } else {
      out.push({
        severity: "safe",
        path,
        code: "relaxed_min",
        message: `Relaxed ${label} from ${String(before)} to ${String(after)}`,
      });
    }
  }
}

export function compareMaxBound(
  before: number | bigint | undefined,
  after: number | bigint | undefined,
  path: string,
  label: string,
  out: SchemaChange[],
): void {
  if (before === after) return;
  if (after === undefined && before !== undefined) {
    out.push({
      severity: "safe",
      path,
      code: "relaxed_max",
      message: `Removed ${label} constraint (was ${String(before)})`,
    });
  } else if (before === undefined && after !== undefined) {
    out.push({
      severity: "breaking",
      path,
      code: "tightened_max",
      message: `Added ${label} constraint (${String(after)})`,
    });
  } else if (before !== undefined && after !== undefined) {
    if (after < before) {
      out.push({
        severity: "breaking",
        path,
        code: "tightened_max",
        message: `Tightened ${label} from ${String(before)} to ${String(after)}`,
      });
    } else {
      out.push({
        severity: "safe",
        path,
        code: "relaxed_max",
        message: `Relaxed ${label} from ${String(before)} to ${String(after)}`,
      });
    }
  }
}

export function effectiveLower(min?: number, exMin?: number): EffectiveBound | undefined {
  if (min === undefined && exMin === undefined) return undefined;
  if (min !== undefined && exMin === undefined) return { value: min, exclusive: false };
  if (min === undefined && exMin !== undefined) return { value: exMin, exclusive: true };
  if (exMin! >= min!) return { value: exMin!, exclusive: true };
  return { value: min!, exclusive: false };
}

export function effectiveUpper(max?: number, exMax?: number): EffectiveBound | undefined {
  if (max === undefined && exMax === undefined) return undefined;
  if (max !== undefined && exMax === undefined) return { value: max, exclusive: false };
  if (max === undefined && exMax !== undefined) return { value: exMax, exclusive: true };
  if (exMax! <= max!) return { value: exMax!, exclusive: true };
  return { value: max!, exclusive: false };
}

export function compareNumberLower(
  b: EffectiveBound | undefined,
  a: EffectiveBound | undefined,
  loc: string,
  out: SchemaChange[],
): void {
  if (b === undefined && a === undefined) return;
  if (b !== undefined && a === undefined) {
    out.push({ severity: "safe", path: loc, code: "relaxed_min", message: "Removed lower bound" });
    return;
  }
  if (b === undefined && a !== undefined) {
    out.push({
      severity: "breaking",
      path: loc,
      code: "tightened_min",
      message: `Added lower bound (${a.exclusive ? ">" : ">="} ${a.value})`,
    });
    return;
  }
  if (b!.value === a!.value && b!.exclusive === a!.exclusive) return;
  const tightened = a!.value > b!.value || (a!.value === b!.value && a!.exclusive && !b!.exclusive);
  out.push({
    severity: tightened ? "breaking" : "safe",
    path: loc,
    code: tightened ? "tightened_min" : "relaxed_min",
    message: `${tightened ? "Tightened" : "Relaxed"} lower bound from ${b!.exclusive ? ">" : ">="} ${b!.value} to ${a!.exclusive ? ">" : ">="} ${a!.value}`,
  });
}

export function compareNumberUpper(
  b: EffectiveBound | undefined,
  a: EffectiveBound | undefined,
  loc: string,
  out: SchemaChange[],
): void {
  if (b === undefined && a === undefined) return;
  if (b !== undefined && a === undefined) {
    out.push({ severity: "safe", path: loc, code: "relaxed_max", message: "Removed upper bound" });
    return;
  }
  if (b === undefined && a !== undefined) {
    out.push({
      severity: "breaking",
      path: loc,
      code: "tightened_max",
      message: `Added upper bound (${a.exclusive ? "<" : "<="} ${a.value})`,
    });
    return;
  }
  if (b!.value === a!.value && b!.exclusive === a!.exclusive) return;
  const tightened = a!.value < b!.value || (a!.value === b!.value && a!.exclusive && !b!.exclusive);
  out.push({
    severity: tightened ? "breaking" : "safe",
    path: loc,
    code: tightened ? "tightened_max" : "relaxed_max",
    message: `${tightened ? "Tightened" : "Relaxed"} upper bound from ${b!.exclusive ? "<" : "<="} ${b!.value} to ${a!.exclusive ? "<" : "<="} ${a!.value}`,
  });
}
