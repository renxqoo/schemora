import type { IRNode, NumberNode, TemplatePart } from "../../ir/ast.ts";
import { detectReDoSRisk } from "./redos.ts";
import { SchemaCompileError, type AnalyzeOptions, type CompileWarning } from "./types.ts";

export interface NonNegIntRangeLabel {
  readonly minName: string;
  readonly maxName: string;
  readonly rangePrefix: string;
  readonly minBoundLabel?: string;
  readonly maxBoundLabel?: string;
}

const STRING_RANGE: NonNegIntRangeLabel = {
  minName: "string min length",
  maxName: "string max length",
  rangePrefix: "string length range",
  minBoundLabel: "min",
  maxBoundLabel: "max",
};

const BLOB_RANGE: NonNegIntRangeLabel = {
  minName: "Blob minSize",
  maxName: "Blob maxSize",
  rangePrefix: "Blob size range",
};

const FILE_RANGE: NonNegIntRangeLabel = {
  minName: "File minSize",
  maxName: "File maxSize",
  rangePrefix: "File size range",
};

const UINT8ARRAY_RANGE: NonNegIntRangeLabel = {
  minName: "Uint8Array min byte length",
  maxName: "Uint8Array max byte length",
  rangePrefix: "Uint8Array byte length range",
};

const OBJECT_RANGE: NonNegIntRangeLabel = {
  minName: "object minProps",
  maxName: "object maxProps",
  rangePrefix: "object key count",
  minBoundLabel: "minProps",
  maxBoundLabel: "maxProps",
};

const ARRAY_RANGE: NonNegIntRangeLabel = {
  minName: "array min length",
  maxName: "array max length",
  rangePrefix: "array length",
  minBoundLabel: "min",
  maxBoundLabel: "max",
};

const RECORD_RANGE: NonNegIntRangeLabel = {
  minName: "record minProps",
  maxName: "record maxProps",
  rangePrefix: "record key count",
  minBoundLabel: "minProps",
  maxBoundLabel: "maxProps",
};

const MAP_RANGE: NonNegIntRangeLabel = {
  minName: "Map min size",
  maxName: "Map max size",
  rangePrefix: "Map size",
  minBoundLabel: "min",
  maxBoundLabel: "max",
};

const SET_RANGE: NonNegIntRangeLabel = {
  minName: "Set min size",
  maxName: "Set max size",
  rangePrefix: "Set size",
  minBoundLabel: "min",
  maxBoundLabel: "max",
};

export function assertNonNegIntRange(
  min: number | undefined,
  max: number | undefined,
  label: NonNegIntRangeLabel,
  path: string,
): void {
  if (min !== undefined && (!Number.isInteger(min) || min < 0)) {
    throw new SchemaCompileError(`Invalid ${label.minName}: ${min}`, path, "unsatisfiable");
  }
  if (max !== undefined && (!Number.isInteger(max) || max < 0)) {
    throw new SchemaCompileError(`Invalid ${label.maxName}: ${max}`, path, "unsatisfiable");
  }
  if (min !== undefined && max !== undefined && min > max) {
    const detail =
      label.minBoundLabel !== undefined && label.maxBoundLabel !== undefined
        ? `${label.minBoundLabel} (${min}) > ${label.maxBoundLabel} (${max})`
        : `${min} > ${max}`;
    throw new SchemaCompileError(
      `Unsatisfiable ${label.rangePrefix}: ${detail}`,
      path,
      "unsatisfiable",
    );
  }
}

const F64_BUF = new ArrayBuffer(8);
const F64_VIEW = new Float64Array(F64_BUF);
const U64_VIEW = new BigUint64Array(F64_BUF);

function nextFloatUp(x: number): number {
  if (x === -Infinity) return -Number.MAX_VALUE;
  if (!Number.isFinite(x)) return x;
  if (x === 0) return Number.MIN_VALUE;
  F64_VIEW[0] = x;
  U64_VIEW[0] = x > 0 ? U64_VIEW[0]! + 1n : U64_VIEW[0]! - 1n;
  return F64_VIEW[0];
}

function nextFloatDown(x: number): number {
  return -nextFloatUp(-x);
}

function validateNumberBounds(node: NumberNode, path: string): void {
  const low =
    node.min !== undefined && node.exclusiveMin !== undefined
      ? Math.max(node.min, node.exclusiveMin)
      : (node.min ?? node.exclusiveMin);
  const high =
    node.max !== undefined && node.exclusiveMax !== undefined
      ? Math.min(node.max, node.exclusiveMax)
      : (node.max ?? node.exclusiveMax);

  if (node.exclusiveMin === Infinity) {
    throw new SchemaCompileError(
      "Unsatisfiable number range: exclusiveMin cannot be Infinity",
      path,
      "unsatisfiable",
    );
  }
  if (node.exclusiveMax === -Infinity) {
    throw new SchemaCompileError(
      "Unsatisfiable number range: exclusiveMax cannot be -Infinity",
      path,
      "unsatisfiable",
    );
  }
  if (node.finite || node.int || node.safeInt) {
    if (node.min === Infinity || node.max === -Infinity) {
      throw new SchemaCompileError(
        "Unsatisfiable number range: finite number cannot satisfy Infinity bound",
        path,
        "unsatisfiable",
      );
    }
    if (node.exclusiveMin !== undefined && node.exclusiveMin >= Number.MAX_VALUE) {
      throw new SchemaCompileError(
        `Unsatisfiable number range: no finite number exists above ${node.exclusiveMin}`,
        path,
        "unsatisfiable",
      );
    }
    if (node.exclusiveMax !== undefined && node.exclusiveMax <= -Number.MAX_VALUE) {
      throw new SchemaCompileError(
        `Unsatisfiable number range: no finite number exists below ${node.exclusiveMax}`,
        path,
        "unsatisfiable",
      );
    }
  }

  if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
    throw new SchemaCompileError(
      `Unsatisfiable number range: min (${node.min}) > max (${node.max})`,
      path,
      "unsatisfiable",
    );
  }
  if (node.exclusiveMin !== undefined && node.max !== undefined && node.exclusiveMin >= node.max) {
    throw new SchemaCompileError(
      `Unsatisfiable number range: exclusiveMin (${node.exclusiveMin}) >= max (${node.max})`,
      path,
      "unsatisfiable",
    );
  }
  if (node.min !== undefined && node.exclusiveMax !== undefined && node.min >= node.exclusiveMax) {
    throw new SchemaCompileError(
      `Unsatisfiable number range: min (${node.min}) >= exclusiveMax (${node.exclusiveMax})`,
      path,
      "unsatisfiable",
    );
  }
  if (
    node.exclusiveMin !== undefined &&
    node.exclusiveMax !== undefined &&
    (node.exclusiveMin >= node.exclusiveMax || nextFloatUp(node.exclusiveMin) >= node.exclusiveMax)
  ) {
    throw new SchemaCompileError(
      `Unsatisfiable number range: exclusiveMin (${node.exclusiveMin}) >= exclusiveMax (${node.exclusiveMax})`,
      path,
      "unsatisfiable",
    );
  }
  if (node.int || node.safeInt) {
    let minInt = -Number.MAX_VALUE;
    if (low !== undefined) {
      if (node.exclusiveMin !== undefined && low === node.exclusiveMin) {
        const candidate = Math.floor(low) + 1;
        minInt = Math.max(minInt, candidate > low ? candidate : Math.ceil(nextFloatUp(low)));
      } else {
        minInt = Math.max(minInt, Math.ceil(low));
      }
    }
    let maxInt = Number.MAX_VALUE;
    if (high !== undefined) {
      if (node.exclusiveMax !== undefined && high === node.exclusiveMax) {
        const candidate = Math.ceil(high) - 1;
        maxInt = Math.min(maxInt, candidate < high ? candidate : Math.floor(nextFloatDown(high)));
      } else {
        maxInt = Math.min(maxInt, Math.floor(high));
      }
    }
    if (node.safeInt) {
      minInt = Math.max(minInt, Number.MIN_SAFE_INTEGER);
      maxInt = Math.min(maxInt, Number.MAX_SAFE_INTEGER);
    }
    if (minInt > maxInt) {
      throw new SchemaCompileError(
        `Unsatisfiable integer range: no ${node.safeInt ? "safe " : ""}integer exists between ${low ?? minInt} and ${high ?? maxInt}`,
        path,
        "unsatisfiable",
      );
    }
  }
  if (
    node.multipleOf !== undefined &&
    (!Number.isFinite(node.multipleOf) || node.multipleOf <= 0)
  ) {
    throw new SchemaCompileError(
      `multipleOf must be a positive finite number`,
      path,
      "unsatisfiable",
    );
  }
}

function validateTemplateParts(
  parts: readonly TemplatePart[],
  path: string,
  opts: AnalyzeOptions,
  warnings: CompileWarning[],
): void {
  for (const part of parts) {
    if (typeof part === "string" || part instanceof RegExp) continue;
    if ("min" in part) {
      assertNonNegIntRange(part.min, part.max, STRING_RANGE, path);
    } else if ("base" in part) {
      validateTemplateParts([part.base], path, opts, warnings);
      validateNode(part.constraints, path, opts, warnings);
    } else if ("parts" in part) {
      validateTemplateParts(part.parts, path, opts, warnings);
    } else if ("anyOf" in part) {
      validateTemplateParts(part.anyOf, path, opts, warnings);
    }
  }
}

export function validateNode(
  node: IRNode,
  path: string,
  opts: AnalyzeOptions,
  warnings: CompileWarning[],
): void {
  switch (node.kind) {
    case "string":
      assertNonNegIntRange(node.min, node.max, STRING_RANGE, path);
      if (node.pattern !== undefined) {
        if ("parts" in node.pattern) {
          validateTemplateParts(node.pattern.parts, path, opts, warnings);
        }
        const risk = detectReDoSRisk(node.pattern);
        if (risk !== null) {
          if (opts.rejectReDoS) {
            throw new SchemaCompileError(risk, path, "redos_risk");
          }
          warnings.push({ path, code: "potential_redos", message: risk });
        }
      }
      return;
    case "number":
      validateNumberBounds(node, path);
      return;
    case "bigint":
      if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
        throw new SchemaCompileError(
          `Unsatisfiable bigint range: ${node.min} > ${node.max}`,
          path,
          "unsatisfiable",
        );
      }
      return;
    case "date":
      if (node.min !== undefined && Number.isNaN(node.min)) {
        throw new SchemaCompileError("Invalid Date min bound (NaN)", path, "unsatisfiable");
      }
      if (node.max !== undefined && Number.isNaN(node.max)) {
        throw new SchemaCompileError("Invalid Date max bound (NaN)", path, "unsatisfiable");
      }
      if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
        throw new SchemaCompileError(
          `Unsatisfiable Date range: ${new Date(node.min).toISOString()} > ${new Date(node.max).toISOString()}`,
          path,
          "unsatisfiable",
        );
      }
      return;
    case "blob":
      assertNonNegIntRange(node.minSize, node.maxSize, node.file ? FILE_RANGE : BLOB_RANGE, path);
      if (node.mime !== undefined && node.mime.length === 0) {
        throw new SchemaCompileError(
          "Allowed MIME list must contain at least one type",
          path,
          "unsatisfiable",
        );
      }
      return;
    case "uint8array":
      assertNonNegIntRange(node.min, node.max, UINT8ARRAY_RANGE, path);
      return;
    case "enum":
      if (node.values.length === 0) {
        throw new SchemaCompileError("Enum must contain at least one value", path, "unsatisfiable");
      }
      return;
    case "object":
      assertNonNegIntRange(node.minProps, node.maxProps, OBJECT_RANGE, path);
      return;
    case "array":
      assertNonNegIntRange(node.min, node.max, ARRAY_RANGE, path);
      return;
    case "record":
      assertNonNegIntRange(node.minProps, node.maxProps, RECORD_RANGE, path);
      return;
    case "map":
      assertNonNegIntRange(node.min, node.max, MAP_RANGE, path);
      return;
    case "set":
      assertNonNegIntRange(node.min, node.max, SET_RANGE, path);
      return;
    case "boolean":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "never":
    case "literal":
    case "optional":
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "readonly":
    case "tuple":
    case "instanceof":
    case "union":
    case "xor":
    case "conditional":
    case "intersection":
    case "refine":
    case "codec":
    case "transform":
    case "lazy":
    case "custom":
      return;
    default: {
      const _: never = node;
      void _;
    }
  }
}
