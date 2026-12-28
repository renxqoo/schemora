import type { IRNode, LiteralValue } from "../../ir/ast.ts";
import { BUILTIN_CODEC_PROJECTIONS } from "../../ir/builtin-codecs.ts";
import { hasPropertyDefault } from "../../ir/properties.ts";

export function literalToTs(value: LiteralValue): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number" && !Number.isFinite(value)) return "number";
  return JSON.stringify(value);
}

export function isFiniteKeyNode(
  node: IRNode,
  side: "in" | "out",
  seen = new Set<IRNode>(),
): boolean {
  switch (node.kind) {
    case "literal":
    case "enum":
      return true;
    case "optional":
    case "readonly":
    case "refine":
    case "default":
      return isFiniteKeyNode(node.inner, side, seen);
    case "union":
    case "xor":
      return node.options.length > 0 && node.options.every((o) => isFiniteKeyNode(o, side, seen));
    case "codec":
      return isFiniteKeyNode(side === "in" ? node.wire : node.domain, side, seen);
    case "transform":
      return isFiniteKeyNode(side === "in" ? node.inner : node.output, side, seen);
    case "lazy": {
      if (seen.has(node)) return false;
      const next = new Set(seen);
      next.add(node);
      return isFiniteKeyNode(node.getter().__ir, side, next);
    }
    default:
      return false;
  }
}

export function isRecordKeySafe(
  node: IRNode,
  side: "in" | "out",
  seen = new Set<IRNode>(),
): boolean {
  switch (node.kind) {
    case "string":
    case "number":
    case "symbol":
    case "never":
      return true;
    case "literal":
      return typeof node.value === "string" || typeof node.value === "number";
    case "enum":
      return true;
    case "optional":
    case "readonly":
    case "refine":
      return isRecordKeySafe(node.inner, side, seen);
    case "union":
    case "xor":
      return node.options.every((o) => isRecordKeySafe(o, side, seen));
    case "codec":
      if (side === "in" && node.builtin === "jsonString") return true;
      return isRecordKeySafe(side === "in" ? node.wire : node.domain, side, seen);
    case "transform":
      return isRecordKeySafe(side === "in" ? node.inner : node.output, side, seen);
    case "lazy": {
      if (seen.has(node)) return false;
      const next = new Set(seen);
      next.add(node);
      return isRecordKeySafe(node.getter().__ir, side, next);
    }
    default:
      return false;
  }
}

export function irToTsType(node: IRNode, side: "in" | "out", seen = new Set<IRNode>()): string {
  switch (node.kind) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "bigint":
      return "bigint";
    case "date":
      return "Date";
    case "blob":
      return node.file ? "File" : "Blob";
    case "uint8array":
      return "Uint8Array";
    case "symbol":
      return "symbol";
    case "null":
      return "null";
    case "undefined":
      return "undefined";
    case "unknown":
    case "instanceof":
    case "custom":
      return "unknown";
    case "conditional":
      if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
        return `(${irToTsType(node.thenBranch, side, seen)} | ${irToTsType(node.elseBranch, side, seen)})`;
      }
      return "unknown";
    case "never":
      return "never";
    case "literal":
      return literalToTs(node.value);
    case "enum":
      return node.values.length === 0 ? "never" : `(${node.values.map(literalToTs).join(" | ")})`;
    case "optional":
    case "refine":
      return irToTsType(node.inner, side, seen);
    case "nullable":
      return `(${irToTsType(node.inner, side, seen)} | null)`;
    case "undefinable":
      return `(${irToTsType(node.inner, side, seen)} | undefined)`;
    case "default":
      return side === "in"
        ? `(${irToTsType(node.inner, side, seen)} | undefined)`
        : irToTsType(node.inner, side, seen);
    case "catch":
      return side === "in" ? "unknown" : irToTsType(node.inner, side, seen);
    case "readonly":
      return side === "out"
        ? `Readonly<${irToTsType(node.inner, side, seen)}>`
        : irToTsType(node.inner, side, seen);
    case "object": {
      const members = node.props.map((p) => {
        const hasDef = hasPropertyDefault(p.schema);
        const opt = side === "in" ? p.optional || hasDef : p.optional && !hasDef;
        return `${JSON.stringify(p.key)}${opt ? "?" : ""}: ${irToTsType(p.schema, side, seen)}`;
      });
      return `{ ${members.join("; ")} }`;
    }
    case "array":
      return `(${irToTsType(node.item, side, seen)})[]`;
    case "tuple": {
      const items = node.items.map((it) => irToTsType(it, side, seen));
      if (node.rest !== undefined) items.push(`...(${irToTsType(node.rest, side, seen)})[]`);
      return `[${items.join(", ")}]`;
    }
    case "record": {
      const safeKey = isRecordKeySafe(node.key, side, seen);
      const k = safeKey ? irToTsType(node.key, side, seen) : "string";
      const v = irToTsType(node.value, side, seen);
      return safeKey && isFiniteKeyNode(node.key, side, seen)
        ? `Partial<Record<${k}, ${v}>>`
        : `Record<${k}, ${v}>`;
    }
    case "map":
      return `Map<${irToTsType(node.key, side, seen)}, ${irToTsType(node.value, side, seen)}>`;
    case "set":
      return `Set<${irToTsType(node.item, side, seen)}>`;
    case "union":
    case "xor":
      return node.options.length === 0
        ? "never"
        : `(${node.options.map((o) => irToTsType(o, side, seen)).join(" | ")})`;
    case "intersection":
      return `(${irToTsType(node.left, side, seen)} & ${irToTsType(node.right, side, seen)})`;
    case "codec": {
      if (side === "in" && node.builtin !== undefined) {
        const wireTsType = BUILTIN_CODEC_PROJECTIONS[node.builtin].wireTsType;
        if (wireTsType !== undefined) return wireTsType;
      }
      return side === "in"
        ? irToTsType(node.wire, "in", seen)
        : irToTsType(node.domain, "out", seen);
    }
    case "transform":
      return side === "in"
        ? irToTsType(node.inner, "in", seen)
        : irToTsType(node.output, "out", seen);
    case "lazy": {
      if (seen.has(node)) return "unknown";
      const next = new Set(seen);
      next.add(node);
      return irToTsType(node.getter().__ir, side, next);
    }
  }
}
