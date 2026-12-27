import { refineWithDepth } from "../ir/builders.ts";
import type { EncodableSchema, Schema } from "../ir/nodes.ts";
import { refIsNode } from "../ref/interpreter.ts";
import type { Bindings, SchemaResources } from "./references.ts";

export interface Compiled {
  readonly refs: readonly unknown[];
  target?: EncodableSchema;
  lazy?: EncodableSchema;
  mark?: MarkLocations;
  patterns?: readonly { re: RegExp }[];
  prefix?: number;
  hasTail?: boolean;
  contains?: EncodableSchema;
  readonly depth: number;
}

// A resource contributes only names that were not bound on the path to it.
// Re-entering it cannot add the same binding again, so cycles reach a stable
// scope. Sibling paths keep separate caches whenever their bindings differ.
export class Scope {
  readonly compiled = new WeakMap<object, Compiled>();
  private readonly children = new Map<Bindings, Scope>();
  constructor(
    readonly resources: SchemaResources,
    readonly bindings: Bindings = new Map(),
    readonly matches = createMatcher(),
  ) {}
  enter(raw: object): Scope {
    const local = this.resources.anchorsFor(raw);
    if (!local) return this;
    const seen = this.children.get(local);
    if (seen) return seen;
    let extended: Map<string, Record<string, unknown>> | undefined;
    for (const [name, anchor] of local)
      if (!this.bindings.has(name)) {
        extended ??= new Map(this.bindings);
        extended.set(name, anchor);
      }
    const next = extended ? new Scope(this.resources, extended, this.matches) : this;
    this.children.set(local, next);
    return next;
  }
}

// Annotation collection can ask the same question as validation, e.g.
// each recursive contains would otherwise double the work on its subtree.
// Share completed checks only during one synchronous descent. The budget
// is part of the key and no input survives the outermost call.
function createMatcher() {
  type Cache = WeakMap<object, Map<EncodableSchema, Map<number, boolean>>>;
  let active: Cache | undefined;
  return (schema: EncodableSchema, value: unknown, remaining: number): boolean => {
    if (!value || typeof value !== "object") return refIsNode(schema.__ir, value, 0, remaining);
    if (!active) {
      active = new WeakMap();
      try {
        return refIsNode(schema.__ir, value, 0, remaining);
      } finally {
        active = undefined;
      }
    }
    let bySchema = active.get(value);
    if (!bySchema) {
      bySchema = new Map();
      active.set(value, bySchema);
    }
    let byBudget = bySchema.get(schema);
    if (!byBudget) {
      byBudget = new Map();
      bySchema.set(schema, byBudget);
    }
    const previous = byBudget.get(remaining);
    if (previous !== undefined) return previous;
    const result = refIsNode(schema.__ir, value, 0, remaining);
    byBudget.set(remaining, result);
    return result;
  };
}

type Collection = Record<string, unknown> | unknown[];
type MarkLocations = (value: Collection, seen: Set<string | number>, remaining: number) => void;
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
  const names = Object.keys(obj.properties ?? {});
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
  return (value, seen, remaining) => {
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
  };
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
