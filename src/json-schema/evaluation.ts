import { refineWithDepth } from "../ir/builders.ts";
import type { EncodableSchema, Schema } from "../ir/schema-types.ts";
import type { Collection, Compiled, MarkLocations, Scope } from "./scope.ts";

const markAll: MarkLocations = (value, seen) => {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) seen.add(i);
  } else for (const key of Object.keys(value)) seen.add(key);
};

// Build one annotation plan for both object and array instances. The current
// schema already succeeded. Only alternatives and conditions need a success
// check because validation can short-circuit before all matches are known.
function annotations(obj: Record<string, unknown>, scope: Scope, entry: Compiled): MarkLocations {
  const { matches } = scope;
  const names =
    typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties)
      ? Object.keys(obj.properties)
      : [];
  const patterns = entry.patterns ?? [];
  const allProperties = obj.additionalProperties !== undefined;
  const steps: MarkLocations[] = [];
  function child(raw: unknown) {
    return raw && typeof raw === "object" ? scope.enter(raw).compiled.get(raw) : undefined;
  }
  function include(raw: unknown, when?: (value: Collection, remaining: number) => boolean) {
    const childEntry = child(raw);
    if (childEntry)
      steps.push((value, seen, remaining) => {
        if (!when || when(value, remaining)) childEntry.mark?.(value, seen, remaining);
      });
  }
  for (const raw of entry.refs) include(raw);
  if (Array.isArray(obj.allOf)) for (const raw of obj.allOf) include(raw);
  for (const group of [obj.anyOf, obj.oneOf]) {
    if (Array.isArray(group))
      for (const raw of group) {
        const branch = child(raw);
        if (branch)
          include(raw, (value, remaining) =>
            matches(branch.lazy ?? branch.target!, value, remaining),
          );
      }
  }
  for (const deps of [obj.dependencies, obj.dependentSchemas]) {
    if (deps && typeof deps === "object")
      for (const [name, rule] of Object.entries(deps)) {
        include(rule, (value) => !Array.isArray(value) && Object.hasOwn(value, name));
      }
  }
  if (obj.if !== undefined) {
    const condition = child(obj.if),
      thenBranch = child(obj.then),
      elseBranch = child(obj.else);
    const always = obj.if === true;
    steps.push((value, seen, remaining) => {
      if (always || (condition && matches(condition.lazy ?? condition.target!, value, remaining))) {
        condition?.mark?.(value, seen, remaining);
        thenBranch?.mark?.(value, seen, remaining);
      } else elseBranch?.mark?.(value, seen, remaining);
    });
  }
  return (value, seen, remaining) =>
    matches.withMatchCache(() => {
      if (Array.isArray(value)) {
        if (entry.hasTail) return markAll(value, seen, remaining);
        const prefix = Math.min(entry.prefix ?? 0, value.length);
        for (let i = 0; i < prefix; i++) seen.add(i);
        if (entry.contains)
          for (let i = prefix; i < value.length; i++) {
            if (matches(entry.contains, value[i], remaining)) seen.add(i);
          }
      } else {
        if (allProperties) return markAll(value, seen, remaining);
        for (const name of names) seen.add(name);
        if (patterns.length)
          for (const name of Object.keys(value)) {
            if (patterns.some(({ re }) => re.test(name))) seen.add(name);
          }
      }
      for (const step of steps) step(value, seen, remaining);
    });
}

// Export successful annotations to callers, even if this node has no
// unevaluated keyword of its own. Each rule checks its own scope first.
export function applyUnevaluated(
  obj: Record<string, unknown>,
  scope: Scope,
  entry: Compiled,
  result: EncodableSchema,
  compileChild: (raw: unknown) => EncodableSchema,
): EncodableSchema {
  const { matches } = scope;
  const mark = annotations(obj, scope, entry);
  const properties = obj.unevaluatedProperties !== undefined;
  const items = obj.unevaluatedItems !== undefined;
  for (const keyword of ["unevaluatedProperties", "unevaluatedItems"] as const) {
    if (obj[keyword] === undefined) continue;
    const rule = compileChild(obj[keyword]);
    result = refineWithDepth(
      result as Schema<unknown>,
      (value, remaining) => {
        if (
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) !== (keyword === "unevaluatedItems")
        )
          return true;
        return matches.withMatchCache(() => {
          const seen = new Set<string | number>();
          mark(value as Collection, seen, remaining);
          if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++)
              if (!seen.has(i) && !matches(rule, value[i], remaining)) return false;
            return true;
          }
          const record = value as Record<string, unknown>;
          return Object.keys(record).every(
            (key) => seen.has(key) || matches(rule, record[key], remaining),
          );
        });
      },
      { id: keyword },
    );
  }
  // This applies only to the matching instance kind. An object keyword
  // cannot hide unexamined array elements from the parent, or vice versa.
  entry.mark = (value, seen, remaining) => {
    const closed = Array.isArray(value) ? items : properties;
    // Parents enter through the same lazy edge as the validator. The
    // local rule above already runs inside that edge.
    return (closed ? markAll : mark)(value, seen, entry.lazy ? remaining - 1 : remaining);
  };
  return result;
}
