import type { IRNode, LiteralValue } from "../../ir/ast.ts";
import { BUILTIN_CODEC_PROJECTIONS } from "../../ir/builtin-codecs.ts";
import { hasPropertyDefault } from "../../ir/properties.ts";

export function literalToTs(value: LiteralValue): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number" && !Number.isFinite(value)) return "number";
  return JSON.stringify(value);
}

interface KeyCheckResult {
  readonly value: boolean;
  readonly cyclic: boolean;
}

function isFiniteKeyNodeInner(
  node: IRNode,
  side: "in" | "out",
  seen: Set<IRNode>,
  memo: WeakMap<IRNode, boolean>,
): KeyCheckResult {
  const cached = memo.get(node);
  if (cached !== undefined) return { value: cached, cyclic: false };
  let res: KeyCheckResult;
  switch (node.kind) {
    case "literal":
    case "enum":
      res = { value: true, cyclic: false };
      break;
    case "optional":
    case "readonly":
    case "refine":
    case "default":
      res = isFiniteKeyNodeInner(node.inner, side, seen, memo);
      break;
    case "union":
    case "xor": {
      if (node.options.length === 0) {
        res = { value: false, cyclic: false };
        break;
      }
      let cyclic = false;
      let allFinite = true;
      for (let i = 0; i < node.options.length; i++) {
        const sub = isFiniteKeyNodeInner(node.options[i]!, side, seen, memo);
        if (sub.cyclic) cyclic = true;
        if (!sub.value) {
          allFinite = false;
          // A definite non-cyclic `false` makes the whole union `false` regardless of cycles.
          if (!sub.cyclic) {
            cyclic = false;
            break;
          }
        }
      }
      res = { value: allFinite, cyclic };
      break;
    }
    case "codec":
      res = isFiniteKeyNodeInner(side === "in" ? node.wire : node.domain, side, seen, memo);
      break;
    case "transform":
      res = isFiniteKeyNodeInner(side === "in" ? node.inner : node.output, side, seen, memo);
      break;
    case "lazy": {
      if (seen.has(node)) return { value: false, cyclic: true };
      const next = new Set(seen);
      next.add(node);
      res = isFiniteKeyNodeInner(node.getter().__ir, side, next, memo);
      break;
    }
    default:
      res = { value: false, cyclic: false };
  }
  if (!res.cyclic) memo.set(node, res.value);
  return res;
}

export function isFiniteKeyNode(
  node: IRNode,
  side: "in" | "out",
  seen = new Set<IRNode>(),
  memo = new WeakMap<IRNode, boolean>(),
): boolean {
  return isFiniteKeyNodeInner(node, side, seen, memo).value;
}

function isRecordKeySafeInner(
  node: IRNode,
  side: "in" | "out",
  seen: Set<IRNode>,
  memo: WeakMap<IRNode, boolean>,
): KeyCheckResult {
  const cached = memo.get(node);
  if (cached !== undefined) return { value: cached, cyclic: false };
  let res: KeyCheckResult;
  switch (node.kind) {
    case "string":
    case "number":
    case "symbol":
    case "never":
    case "enum":
      res = { value: true, cyclic: false };
      break;
    case "literal":
      res = {
        value: typeof node.value === "string" || typeof node.value === "number",
        cyclic: false,
      };
      break;
    case "optional":
    case "readonly":
    case "refine":
      res = isRecordKeySafeInner(node.inner, side, seen, memo);
      break;
    case "union":
    case "xor": {
      let cyclic = false;
      let allSafe = true;
      for (let i = 0; i < node.options.length; i++) {
        const sub = isRecordKeySafeInner(node.options[i]!, side, seen, memo);
        if (sub.cyclic) cyclic = true;
        if (!sub.value) {
          allSafe = false;
          if (!sub.cyclic) {
            cyclic = false;
            break;
          }
        }
      }
      res = { value: allSafe, cyclic };
      break;
    }
    case "codec":
      if (side === "in" && node.builtin === "jsonString") {
        res = { value: true, cyclic: false };
        break;
      }
      res = isRecordKeySafeInner(side === "in" ? node.wire : node.domain, side, seen, memo);
      break;
    case "transform":
      res = isRecordKeySafeInner(side === "in" ? node.inner : node.output, side, seen, memo);
      break;
    case "lazy": {
      if (seen.has(node)) return { value: false, cyclic: true };
      const next = new Set(seen);
      next.add(node);
      res = isRecordKeySafeInner(node.getter().__ir, side, next, memo);
      break;
    }
    default:
      res = { value: false, cyclic: false };
  }
  if (!res.cyclic) memo.set(node, res.value);
  return res;
}

export function isRecordKeySafe(
  node: IRNode,
  side: "in" | "out",
  seen = new Set<IRNode>(),
  memo = new WeakMap<IRNode, boolean>(),
): boolean {
  return isRecordKeySafeInner(node, side, seen, memo).value;
}

// Bound inline TS type expansion on deeply shared non-lazy DAGs (I40) so
// in-file `.ts` transforms stay O(1) bounded instead of blowing up O(2^d).
const MAX_TS_TYPE_NODES = 4096;

interface TsTypeBudget {
  remaining: number;
  exceeded: boolean;
  readonly safeKeyMemo: {
    readonly in: WeakMap<IRNode, boolean>;
    readonly out: WeakMap<IRNode, boolean>;
  };
  readonly finiteKeyMemo: {
    readonly in: WeakMap<IRNode, boolean>;
    readonly out: WeakMap<IRNode, boolean>;
  };
}

export function irToTsType(node: IRNode, side: "in" | "out", seen = new Set<IRNode>()): string {
  const budget: TsTypeBudget = {
    remaining: MAX_TS_TYPE_NODES,
    exceeded: false,
    safeKeyMemo: { in: new WeakMap(), out: new WeakMap() },
    finiteKeyMemo: { in: new WeakMap(), out: new WeakMap() },
  };
  const result = irToTsTypeInner(node, side, seen, budget);
  return budget.exceeded ? "unknown" : result;
}

function irToTsTypeInner(
  node: IRNode,
  side: "in" | "out",
  seen: Set<IRNode>,
  budget: TsTypeBudget,
): string {
  if (budget.exceeded) return "unknown";
  if (--budget.remaining < 0) {
    budget.exceeded = true;
    return "unknown";
  }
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
        return `(${irToTsTypeInner(node.thenBranch, side, seen, budget)} | ${irToTsTypeInner(node.elseBranch, side, seen, budget)})`;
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
      return irToTsTypeInner(node.inner, side, seen, budget);
    case "nullable":
      return `(${irToTsTypeInner(node.inner, side, seen, budget)} | null)`;
    case "undefinable":
      return `(${irToTsTypeInner(node.inner, side, seen, budget)} | undefined)`;
    case "default":
      return side === "in"
        ? `(${irToTsTypeInner(node.inner, side, seen, budget)} | undefined)`
        : irToTsTypeInner(node.inner, side, seen, budget);
    case "catch":
      return side === "in" ? "unknown" : irToTsTypeInner(node.inner, side, seen, budget);
    case "readonly":
      return side === "out"
        ? `Readonly<${irToTsTypeInner(node.inner, side, seen, budget)}>`
        : irToTsTypeInner(node.inner, side, seen, budget);
    case "object": {
      const members = node.props.map((p) => {
        const hasDef = hasPropertyDefault(p.schema);
        const opt = side === "in" ? p.optional || hasDef : p.optional && !hasDef;
        return `${JSON.stringify(p.key)}${opt ? "?" : ""}: ${irToTsTypeInner(p.schema, side, seen, budget)}`;
      });
      return `{ ${members.join("; ")} }`;
    }
    case "array":
      return `(${irToTsTypeInner(node.item, side, seen, budget)})[]`;
    case "tuple": {
      const items = node.items.map((it) => irToTsTypeInner(it, side, seen, budget));
      if (node.rest !== undefined) {
        items.push(`...(${irToTsTypeInner(node.rest, side, seen, budget)})[]`);
      }
      return `[${items.join(", ")}]`;
    }
    case "record": {
      const safeKey = isRecordKeySafe(node.key, side, seen, budget.safeKeyMemo[side]);
      const k = safeKey ? irToTsTypeInner(node.key, side, seen, budget) : "string";
      const v = irToTsTypeInner(node.value, side, seen, budget);
      return safeKey && isFiniteKeyNode(node.key, side, seen, budget.finiteKeyMemo[side])
        ? `Partial<Record<${k}, ${v}>>`
        : `Record<${k}, ${v}>`;
    }
    case "map":
      return `Map<${irToTsTypeInner(node.key, side, seen, budget)}, ${irToTsTypeInner(node.value, side, seen, budget)}>`;
    case "set":
      return `Set<${irToTsTypeInner(node.item, side, seen, budget)}>`;
    case "union":
    case "xor":
      return node.options.length === 0
        ? "never"
        : `(${node.options.map((o) => irToTsTypeInner(o, side, seen, budget)).join(" | ")})`;
    case "intersection":
      return `(${irToTsTypeInner(node.left, side, seen, budget)} & ${irToTsTypeInner(node.right, side, seen, budget)})`;
    case "codec": {
      if (side === "in" && node.builtin !== undefined) {
        const wireTsType = BUILTIN_CODEC_PROJECTIONS[node.builtin].wireTsType;
        if (wireTsType !== undefined) return wireTsType;
      }
      return side === "in"
        ? irToTsTypeInner(node.wire, "in", seen, budget)
        : irToTsTypeInner(node.domain, "out", seen, budget);
    }
    case "transform":
      return side === "in"
        ? irToTsTypeInner(node.inner, "in", seen, budget)
        : irToTsTypeInner(node.output, "out", seen, budget);
    case "lazy": {
      if (seen.has(node)) return "unknown";
      const next = new Set(seen);
      next.add(node);
      return irToTsTypeInner(node.getter().__ir, side, next, budget);
    }
  }
}
