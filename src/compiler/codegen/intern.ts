import type { IRNode, ObjectNode } from "../../ir/ast.ts";
import { isCustomWireBuiltin } from "../../ir/builtin-codecs.ts";
import { needsRuntimeDep } from "../../ir/deps.ts";
import { patternKey } from "../../ir/regex.ts";
import { visitChildren } from "../../ir/traverse.ts";
import { serializeLiteral, serializePrimitiveDefault } from "./utils.ts";

/**
 * Bottom-up structural IR signature interner and outlining policy.
 * Embedding interned child IDs prevents exponential key growth on shared DAGs.
 */
export class NodeInterner {
  private readonly signatures = new Map<string, string>();
  private readonly nodeKeyCache = new WeakMap<IRNode, string>();
  private readonly keyCounts = new Map<string, number>();
  private readonly depIndex: ReadonlyMap<unknown, number>;

  constructor(depIndex: ReadonlyMap<unknown, number>) {
    this.depIndex = depIndex;
  }

  private depId(val: unknown): number {
    const idx = this.depIndex.get(val);
    if (idx === undefined) throw new Error("Unregistered dependency");
    return idx;
  }

  nodeKey(node: IRNode): string {
    const cached = this.nodeKeyCache.get(node);
    if (cached !== undefined) return cached;
    let key: string;
    switch (node.kind) {
      case "string":
        key = `S:${node.patternName ?? ""}:${node.min ?? ""}:${node.max ?? ""}:${node.format ?? ""}:${node.pattern ? patternKey(node.pattern) : ""}:${JSON.stringify(node.startsWith ?? null)}:${JSON.stringify(node.endsWith ?? null)}:${JSON.stringify(node.includes ?? null)}`;
        break;
      case "number":
        key = `N:${node.int ? 1 : 0}:${node.safeInt ? 1 : 0}:${node.finite ? 1 : 0}:${node.min ?? ""}:${node.max ?? ""}:${node.exclusiveMin ?? ""}:${node.exclusiveMax ?? ""}:${node.multipleOf ?? ""}`;
        break;
      case "boolean":
        key = "B";
        break;
      case "bigint":
        key = `BI:${node.min?.toString() ?? ""}:${node.max?.toString() ?? ""}`;
        break;
      case "date":
        key = `DT:${node.min ?? ""}:${node.max ?? ""}`;
        break;
      case "blob":
        key = `BL:${node.file ? 1 : 0}:${node.minSize ?? ""}:${node.maxSize ?? ""}:${node.mime ? JSON.stringify(node.mime) : ""}`;
        break;
      case "uint8array":
        key = `U8:${node.min ?? ""}:${node.max ?? ""}`;
        break;
      case "symbol":
        key = "SY";
        break;
      case "null":
        key = "NL";
        break;
      case "undefined":
        key = "UD";
        break;
      case "unknown":
        key = "UK";
        break;
      case "never":
        key = "NV";
        break;
      case "literal":
        key = `L:${typeof node.value}:${serializeLiteral(node.value)}`;
        break;
      case "enum":
        key = `E:[${node.values.map((v) => `${typeof v}:${serializeLiteral(v)}`).join(",")}]`;
        break;
      case "optional":
      case "nullable":
      case "undefinable":
      case "readonly":
        key = `${node.kind}(${this.nodeKey(node.inner)})`;
        break;
      case "default": {
        const dv = node.defaultValue;
        const dvKey = needsRuntimeDep(dv, node.isFactory)
          ? `dep:${node.isFactory ? 1 : 0}:${this.depId(dv)}`
          : `val:${typeof dv}:${serializePrimitiveDefault(dv)}`;
        key = `DEF(${dvKey},${this.nodeKey(node.inner)})`;
        break;
      }
      case "catch": {
        const fv = node.fallbackValue;
        const fvKey = needsRuntimeDep(fv, node.isFactory)
          ? `dep:${node.isFactory ? 1 : 0}:${this.depId(fv)}`
          : `val:${typeof fv}:${serializePrimitiveDefault(fv)}`;
        key = `CAT(${fvKey},${this.nodeKey(node.inner)})`;
        break;
      }
      case "object":
        key = `O:${node.extraKeys}:${node.minProps ?? ""}:${node.maxProps ?? ""}{${node.props.map((p) => `${JSON.stringify(p.key)}:${p.optional ? 1 : 0}:${this.nodeKey(p.schema)}`).join(",")}}`;
        break;
      case "array":
        key = `A:${node.min ?? ""}:${node.max ?? ""}:${node.unique ? 1 : 0}[${this.nodeKey(node.item)}]`;
        break;
      case "tuple":
        key = `T[${node.items.map((it) => this.nodeKey(it)).join(",")}|${node.rest ? this.nodeKey(node.rest) : ""}]`;
        break;
      case "record":
        key = `R:${node.plainObject ? 1 : 0}:${node.minProps ?? ""}:${node.maxProps ?? ""}<${this.nodeKey(node.key)},${this.nodeKey(node.value)}>`;
        break;
      case "map":
        key = `M:${node.min ?? ""}:${node.max ?? ""}<${this.nodeKey(node.key)},${this.nodeKey(node.value)}>`;
        break;
      case "set":
        key = `ST:${node.min ?? ""}:${node.max ?? ""}<${this.nodeKey(node.item)}>`;
        break;
      case "instanceof":
        key = `IO:${this.depId(node.ctor)}:${JSON.stringify(node.name)}`;
        break;
      case "union":
        key = `U:${JSON.stringify(node.discriminator)}(${node.options.map((o) => this.nodeKey(o)).join("|")})`;
        break;
      case "xor":
        key = `X(${node.options.map((o) => this.nodeKey(o)).join("^")})`;
        break;
      case "conditional":
        key = `IF(${this.nodeKey(node.condition)}?${node.thenBranch ? this.nodeKey(node.thenBranch) : ""}:${node.elseBranch ? this.nodeKey(node.elseBranch) : ""})`;
        break;
      case "intersection":
        key = `IX(${this.nodeKey(node.left)}&${this.nodeKey(node.right)})`;
        break;
      case "refine":
        key = `RF(${this.depId(node.check.fn)}:${node.check.usesDepth ? 1 : 0}:${JSON.stringify(node.check.id)}:${JSON.stringify(node.check.message ?? null)}:${JSON.stringify(node.check.path ?? null)},${this.nodeKey(node.inner)})`;
        break;
      case "codec":
        if (node.builtin !== undefined) {
          key = isCustomWireBuiltin(node.builtin)
            ? `CDBI(${node.builtin}->${this.nodeKey(node.domain)})`
            : `CDBI(${node.builtin},${this.nodeKey(node.wire)}->${this.nodeKey(node.domain)})`;
        } else {
          key = `CD(${JSON.stringify(node.name)}:${this.depId(node.decode)}:${this.depId(node.encode)}:${node.stringifyWireDirect ? this.depId(node.stringifyWireDirect) : ""},${this.nodeKey(node.wire)}->${this.nodeKey(node.domain)})`;
        }
        break;
      case "transform":
        key =
          node.builtin !== undefined
            ? `TRBI(${node.builtin},${this.nodeKey(node.inner)})`
            : `TR(${this.depId(node.fn)}:${JSON.stringify(node.name)},${this.nodeKey(node.inner)},${this.nodeKey(node.output)})`;
        break;
      case "lazy":
        key = `LZ:${JSON.stringify(node.id)}`;
        break;
      case "custom":
        key = `CS(${this.depId(node.predicate)}:${JSON.stringify(node.name)})`;
        break;
      default: {
        const _: never = node;
        void _;
        throw new Error("Unhandled IRNode kind in nodeKey");
      }
    }
    if (node.message !== undefined) {
      key += `@m:${JSON.stringify(node.message)}`;
    }
    let id = this.signatures.get(key);
    if (id === undefined) {
      id = String(this.signatures.size);
      this.signatures.set(key, id);
    }
    this.nodeKeyCache.set(node, id);
    return id;
  }

  residualObjectKey(node: ObjectNode, skipKey: string): string {
    const rest = node.props
      .map((p) =>
        p.key === skipKey
          ? "#"
          : `${JSON.stringify(p.key)}:${p.optional ? 1 : 0}:${this.nodeKey(p.schema)}`,
      )
      .join(",");
    return `${JSON.stringify(skipKey)}:${node.extraKeys}:${node.minProps ?? ""}:${node.maxProps ?? ""}{${rest}}${node.message !== undefined ? `@m:${JSON.stringify(node.message)}` : ""}`;
  }

  indexSubgraph(node: IRNode): void {
    const k = this.nodeKey(node);
    const count = this.keyCounts.get(k) ?? 0;
    this.keyCounts.set(k, count + 1);
    // A repeated signature already has an outlined body. Lazy definitions
    // are separate roots, so never follow their back edges here.
    if (count || node.kind === "lazy") return;
    visitChildren(
      node,
      (child) => {
        this.indexSubgraph(child);
        return false;
      },
      "dependencies",
    );
  }

  shouldOutline(node: IRNode, isTopOfFn: boolean): boolean {
    if (isTopOfFn) return false;
    switch (node.kind) {
      case "object": {
        if (node.props.length >= 6) return true;
        return (this.keyCounts.get(this.nodeKey(node)) ?? 0) > 1;
      }
      case "array":
      case "tuple":
      case "record":
      case "map":
      case "set":
      case "union":
      case "xor":
      case "conditional":
      case "intersection":
        return (this.keyCounts.get(this.nodeKey(node)) ?? 0) > 1;
      case "string":
      case "number":
      case "boolean":
      case "bigint":
      case "date":
      case "blob":
      case "uint8array":
      case "symbol":
      case "null":
      case "undefined":
      case "unknown":
      case "never":
      case "literal":
      case "enum":
      case "optional":
      case "nullable":
      case "undefinable":
      case "default":
      case "catch":
      case "readonly":
      case "instanceof":
      case "refine":
      case "codec":
      case "transform":
      case "lazy":
      case "custom":
        return false;
      default: {
        const _: never = node;
        void _;
        return false;
      }
    }
  }
}
