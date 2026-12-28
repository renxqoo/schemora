import type { StringPattern } from "../../ir/ast.ts";
import { collectIrDeps } from "../../ir/deps.ts";
import { isEncodableNode, isNodePureIdentity } from "../../ir/properties.ts";
import type { AnySchema } from "../../ir/schema-types.ts";
import { patternKey } from "../../ir/template-match.ts";
import { walkNodes } from "../../ir/traverse.ts";
import { sanitizeIdent } from "../codegen/utils.ts";
import { normalizeGraph } from "./normalize.ts";
import { canNodeTerminate, hasUnguardedCycle } from "./recursion.ts";
import { detectReDoSRisk } from "./redos.ts";
import {
  SchemaCompileError,
  type AnalyzedSchema,
  type AnalyzeOptions,
  type CompileWarning,
  type DepEntry,
  type SchemaCompileErrorCode,
} from "./types.ts";

export {
  detectReDoSRisk,
  SchemaCompileError,
  type AnalyzedSchema,
  type AnalyzeOptions,
  type CompileWarning,
  type DepEntry,
  type SchemaCompileErrorCode,
};

export function analyzeSchema(schema: AnySchema, opts: AnalyzeOptions = {}): AnalyzedSchema {
  const { root, lazyDefs, warnings } = normalizeGraph(schema.__ir, opts);
  // Reject zero-step cycles and definitions with no structural exit.
  // An exit is necessary, but arbitrary refinements may still reject every value.
  for (const [id, def] of lazyDefs) {
    const active = new Set([id]);
    if (hasUnguardedCycle(def, lazyDefs) || !canNodeTerminate(def, lazyDefs, active)) {
      throw new SchemaCompileError(
        `Unguarded infinite recursion in lazy schema '${id}' — no finite terminating value exists (wrap recursive reference in .nullable()/.optional()/.array()/s.union())`,
        id,
        "unguarded_recursion",
      );
    }
  }

  // Collision-free sanitized identifiers for lazy definitions (e.g. "a-b" vs "a_b")
  const lazyFnIds = new Map<string, string>();
  const usedSanitized = new Set<string>();
  let collisionSeq = 0;
  for (const id of lazyDefs.keys()) {
    const sanitized = sanitizeIdent(id);
    let base = sanitized;
    while (usedSanitized.has(base)) {
      base = `${sanitized}_${++collisionSeq}`;
    }
    usedSanitized.add(base);
    lazyFnIds.set(id, base);
  }

  // Share the exact same IR dep collector as `schemora/runtime` (`extractDeps`)!
  const collected = collectIrDeps(root, lazyDefs);
  const deps: DepEntry[] = collected.deps.map((d) => ({ id: `_d${d.index}`, value: d.value }));
  const depIndex = collected.depMap;

  const isPureIdentity = isNodePureIdentity(root, lazyDefs);
  const isEncodable = isEncodableNode(root, lazyDefs);

  const regexps: StringPattern[] = [];
  const regexpIndex = new Map<string, number>();
  walkNodes(
    root,
    (node) => {
      if (node.kind === "string" && node.pattern !== undefined) {
        const re = node.pattern;
        const key = patternKey(re);
        if (!regexpIndex.has(key)) {
          regexpIndex.set(key, regexps.length);
          regexps.push(re);
        }
      }
    },
    lazyDefs,
  );

  return {
    root,
    lazyDefs,
    lazyFnIds,
    regexps,
    regexpIndex,
    deps,
    depIndex,
    isPureIdentity,
    isEncodable,
    warnings,
  };
}
