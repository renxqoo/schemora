import type { EncodableSchema, Schema } from "../ir/schema-types.ts";
import { s } from "../schema/api.ts";
import { applyUnevaluated } from "./evaluation.ts";
import {
  buildArraySchema,
  buildCombinators,
  buildNumberSchema,
  buildObjectSchema,
  buildStandaloneCombinator,
  buildStringSchema,
  unionOf,
  type BuildContext,
} from "./import-builders.ts";
import { REFERENCE_KEYS, SchemaResources, UnsupportedJsonSchemaError } from "./references.ts";
import { Scope, type Compiled } from "./scope.ts";
import { SCHEMA_LIST_KEYWORDS, SCHEMA_MAP_KEYWORDS, SCHEMA_SINGLE_KEYWORDS } from "./shared.ts";

export { UnsupportedJsonSchemaError };

const ANNOTATION_ONLY_KEYS = new Set([
  "$schema",
  "$id",
  "$anchor",
  "$dynamicAnchor",
  "$recursiveAnchor",
  "$defs",
  "definitions",
  "$comment",
  "title",
  "description",
  "deprecated",
  "default",
  "examples",
]);

const SUPPORTED_KEYWORDS = new Set([
  ...ANNOTATION_ONLY_KEYS,
  ...REFERENCE_KEYS,
  ...SCHEMA_MAP_KEYWORDS,
  ...SCHEMA_LIST_KEYWORDS,
  ...SCHEMA_SINGLE_KEYWORDS,
  "items",
  "type",
  "const",
  "enum",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "required",
  "minProperties",
  "maxProperties",
  "dependentRequired",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minContains",
  "maxContains",
]);

const ALL_JSON_TYPES = ["null", "boolean", "number", "string", "array", "object"] as const;

export interface FromJsonSchemaOptions {
  /** Retrieval URI of the input document for resolving relative references. */
  readonly baseUri?: string;
  /** Additional documents indexed by retrieval URI. No network requests are made. */
  readonly externalSchemas?: Readonly<Record<string, unknown>>;
  readonly validateFormats?: boolean;
  /** JSON Schema counts Unicode code points for minLength/maxLength instead of UTF-16 code units */
  readonly unicodeCodePointLength?: boolean;
}

interface RefResolveContext {
  readonly scope: Scope;
  readonly depth: number;
}

/**
 * Translates a supported Draft 2020-12 JSON Schema subset into an executable schema.
 * Throws `UnsupportedJsonSchemaError` explicitly for unsupported keywords (never silently ignores them!).
 */
export function fromJsonSchema(raw: unknown, opts: FromJsonSchemaOptions = {}): Schema<unknown> {
  const resources = new SchemaResources(raw, opts.baseUri, opts.externalSchemas);
  return fromJsonSchemaInner(resources.root, opts, {
    scope: new Scope(resources),
    depth: 0,
  }) as Schema<unknown>;
}

function childSchema(
  raw: unknown,
  opts: FromJsonSchemaOptions,
  ctx: RefResolveContext,
): EncodableSchema {
  return fromJsonSchemaInner(raw, opts, { scope: ctx.scope, depth: ctx.depth + 1 });
}

function fromJsonSchemaInner(
  raw: unknown,
  opts: FromJsonSchemaOptions,
  ctx: RefResolveContext,
): EncodableSchema {
  if (typeof raw === "boolean") {
    return raw ? s.unknown() : s.never();
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new UnsupportedJsonSchemaError("Schema must be object or boolean");
  }

  const scope = ctx.scope.enter(raw);
  const cached = scope.compiled.get(raw);
  if (cached) {
    if (cached.target) return cached.lazy ?? cached.target;
    if (cached.depth === ctx.depth)
      throw new UnsupportedJsonSchemaError("Cyclic $ref without descent into a child value");
    return (cached.lazy ??= s.recursive(() => cached.target as Schema<unknown>));
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw new UnsupportedJsonSchemaError(`Unsupported keyword: ${key}`);
    }
  }

  const entry: Compiled = { depth: ctx.depth, refs: scope.resources.targets(obj, scope.bindings) };
  scope.compiled.set(raw, entry);
  const local: RefResolveContext = { scope, depth: ctx.depth };
  let result = buildJsonSchema(obj, opts, local, entry);
  if (scope.resources.tracksEvaluation) {
    result = applyUnevaluated(obj, scope, entry, result, (child) =>
      childSchema(child, opts, local),
    );
  }
  // Re-attach JSON Schema annotations as first-class IR metadata
  const meta: {
    id?: string;
    title?: string;
    description?: string;
    examples?: readonly unknown[];
    deprecated?: boolean;
  } = {};
  if (typeof obj.$id === "string") meta.id = obj.$id;
  if (typeof obj.title === "string") meta.title = obj.title;
  if (typeof obj.description === "string") meta.description = obj.description;
  if (Array.isArray(obj.examples)) meta.examples = obj.examples;
  if (obj.deprecated === true) meta.deprecated = true;
  if (Object.keys(meta).length > 0) {
    result = (result as Schema<unknown>).meta(meta);
  }

  entry.target = result;
  return entry.lazy ?? result;
}

function buildJsonSchema(
  obj: Record<string, unknown>,
  opts: FromJsonSchemaOptions,
  ctx: RefResolveContext,
  entry: Compiled,
): EncodableSchema {
  const { refs } = entry;
  const keys = Object.keys(obj).filter((k) => !ANNOTATION_ONLY_KEYS.has(k));
  if (keys.length === 0) return s.unknown();

  if (refs.length === 1 && keys.length === 1) return fromJsonSchemaInner(refs[0], opts, ctx);

  const buildCtx: BuildContext = {
    scope: ctx.scope,
    opts,
    compileSame: (raw) => fromJsonSchemaInner(raw, opts, ctx),
    compileChild: (raw) => childSchema(raw, opts, ctx),
  };

  if (keys.length === 1) {
    const standalone = buildStandaloneCombinator(keys[0]!, obj, buildCtx);
    if (standalone !== undefined) return standalone;
  }

  let allowedTypes: readonly string[];
  if (obj.type === undefined) {
    allowedTypes = ALL_JSON_TYPES;
  } else if (typeof obj.type === "string") {
    allowedTypes = [obj.type];
  } else if (
    Array.isArray(obj.type) &&
    obj.type.length > 0 &&
    obj.type.every((t): t is string => typeof t === "string")
  ) {
    allowedTypes = obj.type;
  } else {
    throw new UnsupportedJsonSchemaError("Invalid type");
  }

  const branchSchemas: EncodableSchema[] = [];
  for (const t of allowedTypes) {
    switch (t) {
      case "null":
        branchSchemas.push(s.null());
        break;
      case "boolean":
        branchSchemas.push(s.boolean());
        break;
      case "number":
      case "integer":
        branchSchemas.push(buildNumberSchema(obj, t === "integer"));
        break;
      case "string":
        branchSchemas.push(buildStringSchema(obj, opts));
        break;
      case "array":
        branchSchemas.push(buildArraySchema(obj, buildCtx, entry));
        break;
      case "object":
        branchSchemas.push(buildObjectSchema(obj, buildCtx, entry));
        break;
      default:
        throw new UnsupportedJsonSchemaError(`Unknown JSON Schema type: ${t}`);
    }
  }

  let result = unionOf(branchSchemas);
  for (const target of refs) {
    result = s.intersection(buildCtx.compileSame(target), result);
  }
  return buildCombinators(obj, result, buildCtx);
}
