import type { EncodableSchema } from "../ir/schema-types.ts";
import { refIsNode } from "../ref/is.ts";
import type { Bindings, SchemaResources } from "./references.ts";

export type Collection = Record<string, unknown> | unknown[];
export type MarkLocations = (
  value: Collection,
  seen: Set<string | number>,
  remaining: number,
) => void;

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

export interface Matcher {
  (schema: EncodableSchema, value: unknown, remaining: number): boolean;
  readonly withMatchCache: <T>(fn: () => T) => T;
}

// Annotation collection can ask the same question as validation, e.g.
// each recursive contains would otherwise double the work on its subtree.
// Share completed checks only during one synchronous descent. The budget
// is part of the key and no input survives the outermost call.
export function createMatcher(): Matcher {
  type Cache = WeakMap<object, Map<EncodableSchema, Map<number, boolean>>>;
  let active: Cache | undefined;
  const withMatchCache = <T>(fn: () => T): T => {
    if (active !== undefined) return fn();
    active = new WeakMap();
    try {
      return fn();
    } finally {
      active = undefined;
    }
  };
  const match = (schema: EncodableSchema, value: unknown, remaining: number): boolean => {
    if (!value || typeof value !== "object") return refIsNode(schema.__ir, value, 0, remaining);
    if (active === undefined) {
      return withMatchCache(() => refIsNode(schema.__ir, value, 0, remaining));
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
  return Object.assign(match, { withMatchCache });
}

// A resource contributes only names that were not bound on the path to it.
// Re-entering it cannot add the same binding again, so cycles reach a stable
// scope. Sibling paths keep separate caches whenever their bindings differ.
export class Scope {
  readonly compiled = new WeakMap<object, Compiled>();
  private readonly children = new Map<Bindings, Scope>();
  readonly resources: SchemaResources;
  readonly bindings: Bindings;
  readonly matches: Matcher;
  constructor(
    resources: SchemaResources,
    bindings: Bindings = new Map(),
    matches: Matcher = createMatcher(),
  ) {
    this.resources = resources;
    this.bindings = bindings;
    this.matches = matches;
  }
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
