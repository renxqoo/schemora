// Tiny, zero-compiler IR dependency collector shared by both the AOT compiler (`analyze.ts`)
// and `schemora/runtime` (`extractDeps`), guaranteeing 100% identical dep indices without
// pulling the compiler or ref interpreter into production AOT bundles.

import type { IRNode } from "./ast.ts";
import { walkNodes } from "./traverse.ts";

export interface DepEntry {
  readonly index: number;
  readonly value: unknown;
}

export interface CollectedDeps {
  readonly deps: readonly DepEntry[];
  readonly depMap: ReadonlyMap<unknown, number>;
}

export function needsRuntimeDep(value: unknown, isFactory: boolean): boolean {
  return isFactory || typeof value === "symbol" || (typeof value === "object" && value !== null);
}

/**
 * Walks an IR tree in deterministic depth-first order collecting external JS values
 * (closures, constructors, RegExp-independent refs, symbols, object/factory defaults).
 */
export function collectIrDeps(root: IRNode, lazyDefs?: ReadonlyMap<string, IRNode>): CollectedDeps {
  const deps: DepEntry[] = [];
  const depMap = new Map<unknown, number>();

  const regDep = (val: unknown): void => {
    if (!depMap.has(val)) {
      const idx = deps.length;
      depMap.set(val, idx);
      deps.push({ index: idx, value: val });
    }
  };

  walkNodes(
    root,
    (node) => {
      switch (node.kind) {
        case "default":
          if (needsRuntimeDep(node.defaultValue, node.isFactory)) regDep(node.defaultValue);
          return;
        case "catch":
          if (needsRuntimeDep(node.fallbackValue, node.isFactory)) regDep(node.fallbackValue);
          return;
        case "instanceof":
          return regDep(node.ctor);
        case "refine":
          return regDep(node.check.fn);
        case "codec":
          if (node.builtin === undefined) {
            regDep(node.decode);
            regDep(node.encode);
            if (node.stringifyWireDirect !== undefined) regDep(node.stringifyWireDirect);
          }
          return;
        case "transform":
          if (node.builtin === undefined) regDep(node.fn);
          return;
        case "custom":
          return regDep(node.predicate);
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
        case "readonly":
        case "object":
        case "array":
        case "tuple":
        case "record":
        case "map":
        case "set":
        case "union":
        case "xor":
        case "conditional":
        case "intersection":
        case "lazy":
          return;
        default: {
          const _: never = node;
          void _;
          return;
        }
      }
    },
    lazyDefs,
    "dependencies",
  );
  return { deps, depMap };
}

/**
 * Extracts runtime dependency references from a schema for AOT-compiled bundles
 * with zero dependency on the compiler or reference interpreter.
 */
export function extractDeps(schema: { readonly __ir: IRNode }): unknown[] {
  return collectIrDeps(schema.__ir).deps.map((d) => d.value);
}
