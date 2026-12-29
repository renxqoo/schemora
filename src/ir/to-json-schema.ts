// Pure IR to JSON Schema exporter (Draft 2020-12 & LLM-strict) — zero runtime/schema/ref deps.
import {
  DRAFT_2020_12_URI,
  jsonTarget,
  type JsonSchemaObject,
  type JsonSchemaOptions,
} from "../core/json-schema-types.ts";
import { setSafeProp } from "../core/utils.ts";
import type { IRNode, SchemaMeta, TemplatePart } from "./ast.ts";
import { getBuiltinCodecWireJsonSchema } from "./builtin-codecs.ts";
import { BUILTIN_FORMAT_META } from "./format-patterns.ts";
import { hasPropertyDefault, isUnconstrainedString } from "./properties.ts";
import { escapeRegexLiteral, scopedPattern } from "./regex.ts";
import type { AnySchema } from "./schema-types.ts";
import { source as templatePartSource } from "./template-build.ts";

export type { JsonSchemaObject, JsonSchemaOptions };

const JSON_POINTER_TILDE_RE = /~/g;
const JSON_POINTER_SLASH_RE = /\//g;
const META_ONLY_KEYS = new Set(["$id", "title", "description", "examples", "deprecated"]);
const UNSERIALIZABLE = Symbol("unserializable");
const OMIT_PROP = Symbol("omit_prop");
const DAG_INLINE_BUDGET = 1024;
const NAMED_GROUP_TOK = /\\(?:k<([^>]+)>|[\s\S])|\[(?:\\[\s\S]|[^\]\\])*\]|\(\?<(?![=!])([^>]+)>/g;

function disambiguateNamedGroups(src: string, used: Set<string>): string {
  if (!src.includes("(?<")) return src;
  const local = new Set<string>();
  for (const m of src.matchAll(NAMED_GROUP_TOK)) if (m[2]) local.add(m[2]);
  const renames = new Map<string, string>();
  for (const name of local) {
    if (!used.has(name)) {
      used.add(name);
      continue;
    }
    let n = 1;
    while (used.has(`${name}_${n}`) || local.has(`${name}_${n}`)) n++;
    const fresh = `${name}_${n}`;
    renames.set(name, fresh);
    used.add(fresh);
  }
  return renames.size === 0
    ? src
    : src.replace(NAMED_GROUP_TOK, (m, ref?: string, def?: string) =>
        def && renames.has(def)
          ? `(?<${renames.get(def)}>`
          : ref && renames.has(ref)
            ? `\\k<${renames.get(ref)}>`
            : m,
      );
}

function projectTemplatePattern(parts: readonly TemplatePart[]): string {
  const used = new Set<string>();
  return (
    "^" +
    parts.map((p) => templatePartSource(p, (s) => disambiguateNamedGroups(s, used))).join("") +
    "$"
  );
}

function escapeJsonPointerSegment(seg: string): string {
  return encodeURIComponent(
    seg.replace(JSON_POINTER_TILDE_RE, "~0").replace(JSON_POINTER_SLASH_RE, "~1"),
  );
}

function toJsonSafeLiteral(value: unknown): unknown {
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  return value;
}

function toJsonSafeDefault(value: unknown, active = new Set<object>()): unknown {
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return OMIT_PROP;
  }
  if (value === null || typeof value !== "object") return value;
  if (active.has(value)) return UNSERIALIZABLE;
  active.add(value);
  try {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      const converted: unknown = (maybeToJson as (this: unknown) => unknown).call(value);
      if (converted === value) return UNSERIALIZABLE;
      return toJsonSafeDefault(converted, active);
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = toJsonSafeDefault(value[i], active);
        if (item === UNSERIALIZABLE) return UNSERIALIZABLE;
        out.push(item === OMIT_PROP ? null : item);
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      const prop = toJsonSafeDefault((value as Record<string, unknown>)[k], active);
      if (prop === UNSERIALIZABLE) return UNSERIALIZABLE;
      if (prop !== OMIT_PROP) setSafeProp(out, k, prop);
    }
    return out;
  } catch {
    return UNSERIALIZABLE;
  } finally {
    active.delete(value);
  }
}

function isHoistableKind(kind: IRNode["kind"]): boolean {
  switch (kind) {
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "union":
    case "xor":
    case "conditional":
    case "intersection":
    case "nullable":
    case "undefinable":
    case "default":
    case "codec":
    case "transform":
    case "optional":
    case "catch":
    case "readonly":
    case "refine":
      return true;
    default:
      return false;
  }
}

function exportChildren(node: IRNode, side: "wire" | "domain"): readonly IRNode[] {
  switch (node.kind) {
    case "optional":
    case "catch":
    case "readonly":
    case "default":
    case "nullable":
    case "undefinable":
    case "refine":
      return [node.inner];
    case "object":
      return node.props.map((p) => p.schema);
    case "array":
      return [node.item];
    case "tuple":
      return node.rest !== undefined ? [...node.items, node.rest] : node.items;
    case "record":
      return isUnconstrainedString(node.key) ? [node.value] : [node.key, node.value];
    case "union":
    case "xor":
      return node.options;
    case "conditional": {
      const kids: IRNode[] = [node.condition];
      if (node.thenBranch !== undefined) kids.push(node.thenBranch);
      if (node.elseBranch !== undefined) kids.push(node.elseBranch);
      return kids;
    }
    case "intersection":
      return [node.left, node.right];
    case "codec":
      if (side === "wire" && node.builtin !== undefined) {
        if (getBuiltinCodecWireJsonSchema(node.builtin) !== undefined) return [];
      }
      return [side === "wire" ? node.wire : node.domain];
    case "transform":
      return [side === "wire" ? node.inner : node.output];
    default:
      return [];
  }
}

function collectSharedHoistTargets(root: IRNode, side: "wire" | "domain"): Set<IRNode> {
  const sizes = new Map<IRNode, number>();
  const inDegree = new Map<IRNode, number>();
  const visited = new Set<IRNode>();
  const roots: IRNode[] = [root];
  const seenRoots = new Set<IRNode>([root]);

  const measure = (node: IRNode): number => {
    const cached = sizes.get(node);
    if (cached !== undefined) return cached;
    if (node.kind === "lazy") {
      const target = node.getter().__ir;
      if (!seenRoots.has(target)) {
        seenRoots.add(target);
        roots.push(target);
      }
      sizes.set(node, 1);
      return 1;
    }
    sizes.set(node, 1);
    const children = exportChildren(node, side);
    let total = 1;
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      inDegree.set(child, (inDegree.get(child) ?? 0) + 1);
      total = Math.min(DAG_INLINE_BUDGET + 1, total + measure(child));
    }
    visited.add(node);
    sizes.set(node, total);
    return total;
  };

  let exceedsBudget = false;
  for (let i = 0; i < roots.length; i++) {
    if (measure(roots[i]!) > DAG_INLINE_BUDGET) exceedsBudget = true;
  }
  const hoisted = new Set<IRNode>();
  if (!exceedsBudget) return hoisted;
  for (const node of visited) {
    if (node !== root && isHoistableKind(node.kind) && (inDegree.get(node) ?? 0) >= 2) {
      hoisted.add(node);
    }
  }
  return hoisted;
}

interface ExportState {
  readonly opts: Required<JsonSchemaOptions>;
  readonly root: IRNode;
  readonly hoisted: ReadonlySet<IRNode>;
  readonly defs: Record<string, JsonSchemaObject>;
  readonly defTargets: Map<string, IRNode>;
  readonly targetDefNames: WeakMap<IRNode, string>;
  readonly visiting: Set<string>;
}

function makeLlmNullable(schema: JsonSchemaObject): JsonSchemaObject {
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as JsonSchemaObject[];
    if (branches.some((b) => b.type === "null")) return schema;
    if (Object.keys(schema).every((k) => k === "anyOf" || META_ONLY_KEYS.has(k))) {
      return { ...schema, anyOf: [...branches, { type: "null" }] };
    }
  }
  return { anyOf: [schema, { type: "null" }] };
}

function applyMeta(out: JsonSchemaObject, meta?: SchemaMeta): JsonSchemaObject {
  if (meta === undefined) return out;
  const target: JsonSchemaObject = { ...out };
  if (meta.id !== undefined) target.$id = meta.id;
  if (meta.title !== undefined) target.title = meta.title;
  if (meta.description !== undefined) target.description = meta.description;
  if (meta.examples !== undefined && meta.examples.length > 0) {
    const safeExamples: unknown[] = [];
    for (const ex of meta.examples) {
      const safe = toJsonSafeDefault(ex);
      if (safe !== UNSERIALIZABLE && safe !== OMIT_PROP) safeExamples.push(safe);
    }
    if (safeExamples.length > 0) target.examples = safeExamples;
  }
  if (meta.deprecated === true) target.deprecated = true;
  return target;
}

function resolveDefName(baseId: string, target: IRNode, state: ExportState): string {
  const existing = state.targetDefNames.get(target);
  if (existing !== undefined) return existing;
  let name = baseId;
  let seq = 1;
  while (state.defTargets.has(name) && state.defTargets.get(name) !== target) {
    name = `${baseId}_${seq++}`;
  }
  state.defTargets.set(name, target);
  state.targetDefNames.set(target, name);
  return name;
}

function nodeToJsonSchema(node: IRNode, state: ExportState): JsonSchemaObject {
  if (state.hoisted.has(node) && node !== state.root) {
    const defName = resolveDefName("_shared", node, state);
    if (!Object.hasOwn(state.defs, defName) && !state.visiting.has(defName)) {
      state.visiting.add(defName);
      setSafeProp(state.defs, defName, applyMeta(nodeToJsonSchemaCore(node, state), node.meta));
      state.visiting.delete(defName);
    }
    return { $ref: `#/$defs/${escapeJsonPointerSegment(defName)}` };
  }
  return applyMeta(nodeToJsonSchemaCore(node, state), node.meta);
}

function nodeToJsonSchemaCore(node: IRNode, state: ExportState): JsonSchemaObject {
  const { opts } = state;
  switch (node.kind) {
    case "string": {
      const out: JsonSchemaObject = { type: "string" };
      if (node.min !== undefined) out.minLength = node.min;
      if (node.max !== undefined) out.maxLength = node.max;
      const patterns: string[] = [];
      if (node.pattern !== undefined)
        patterns.push(
          "parts" in node.pattern
            ? projectTemplatePattern(node.pattern.parts)
            : scopedPattern(node.pattern),
        );
      if (node.startsWith !== undefined) patterns.push("^" + escapeRegexLiteral(node.startsWith));
      if (node.endsWith !== undefined) patterns.push(escapeRegexLiteral(node.endsWith) + "$");
      if (node.includes !== undefined) patterns.push(escapeRegexLiteral(node.includes));
      if (patterns.length === 1) out.pattern = patterns[0];
      if (patterns.length > 1) out.allOf = patterns.map((pattern) => ({ pattern }));
      if (node.format !== undefined) {
        out.format = BUILTIN_FORMAT_META[node.format].jsonSchemaFormat ?? node.format;
      }
      return out;
    }
    case "number": {
      if (
        node.min === Infinity ||
        node.max === -Infinity ||
        node.exclusiveMin === Infinity ||
        node.exclusiveMax === -Infinity
      ) {
        return { not: {} };
      }
      if (
        node.safeInt &&
        ((node.min !== undefined && node.min > Number.MAX_SAFE_INTEGER) ||
          (node.max !== undefined && node.max < Number.MIN_SAFE_INTEGER) ||
          (node.exclusiveMin !== undefined && node.exclusiveMin >= Number.MAX_SAFE_INTEGER) ||
          (node.exclusiveMax !== undefined && node.exclusiveMax <= Number.MIN_SAFE_INTEGER))
      ) {
        return { not: {} };
      }
      const out: JsonSchemaObject = { type: node.int || node.safeInt ? "integer" : "number" };
      if (node.min !== undefined && Number.isFinite(node.min)) out.minimum = node.min;
      if (node.max !== undefined && Number.isFinite(node.max)) out.maximum = node.max;
      if (node.safeInt) {
        const min = node.min !== undefined && Number.isFinite(node.min) ? node.min : -Infinity;
        const max = node.max !== undefined && Number.isFinite(node.max) ? node.max : Infinity;
        out.minimum = Math.max(min, Number.MIN_SAFE_INTEGER);
        out.maximum = Math.min(max, Number.MAX_SAFE_INTEGER);
      }
      if (node.exclusiveMin !== undefined && Number.isFinite(node.exclusiveMin)) {
        out.exclusiveMinimum = node.exclusiveMin;
      }
      if (node.exclusiveMax !== undefined && Number.isFinite(node.exclusiveMax)) {
        out.exclusiveMaximum = node.exclusiveMax;
      }
      if (
        node.multipleOf !== undefined &&
        Number.isFinite(node.multipleOf) &&
        node.multipleOf > 0
      ) {
        out.multipleOf = node.multipleOf;
      }
      return out;
    }
    case "boolean":
      return { type: "boolean" };
    case "null":
      return { type: "null" };
    case "undefined":
    case "unknown":
      return {};
    case "never":
      return { not: {} };
    case "bigint": {
      const out: JsonSchemaObject = { type: "integer" };
      if (node.min !== undefined) {
        const n = Number(node.min);
        if (Number.isSafeInteger(n)) out.minimum = n;
      }
      if (node.max !== undefined) {
        const n = Number(node.max);
        if (Number.isSafeInteger(n)) out.maximum = n;
      }
      return out;
    }
    case "date":
      return { type: "string", format: "date-time" };
    case "symbol":
      return {};
    case "literal":
      return { const: toJsonSafeLiteral(node.value) };
    case "enum":
      return { enum: node.values.map((v) => toJsonSafeLiteral(v)) };
    case "optional":
    case "catch":
    case "readonly":
      return nodeToJsonSchema(node.inner, state);
    case "default": {
      const inner = nodeToJsonSchema(node.inner, state);
      if (!node.isFactory && node.defaultValue !== undefined) {
        const safe = toJsonSafeDefault(node.defaultValue);
        if (safe !== UNSERIALIZABLE && safe !== OMIT_PROP) {
          return { ...inner, default: safe };
        }
      }
      return inner;
    }
    case "nullable":
      return {
        anyOf: [nodeToJsonSchema(node.inner, state), { type: "null" }],
      };
    case "undefinable":
      return nodeToJsonSchema(node.inner, state);
    case "object": {
      const properties: Record<string, JsonSchemaObject> = {};
      const required: string[] = [];
      for (const prop of node.props) {
        const propSchema = nodeToJsonSchema(prop.schema, state);
        if (opts.target === "llm-strict" && prop.optional && !hasPropertyDefault(prop.schema)) {
          setSafeProp(properties, prop.key, makeLlmNullable(propSchema));
        } else {
          setSafeProp(properties, prop.key, propSchema);
        }
        const isReq =
          opts.target === "llm-strict"
            ? true
            : opts.side === "domain"
              ? !prop.optional || hasPropertyDefault(prop.schema)
              : !prop.optional && !hasPropertyDefault(prop.schema);
        if (isReq) required.push(prop.key);
      }
      const out: JsonSchemaObject = {
        type: "object",
        properties,
      };
      if (required.length > 0 || opts.target === "llm-strict") out.required = required;
      if (opts.target === "llm-strict" || node.extraKeys === "reject") {
        out.additionalProperties = false;
      }
      if (node.minProps !== undefined) out.minProperties = node.minProps;
      if (node.maxProps !== undefined) out.maxProperties = node.maxProps;
      return out;
    }
    case "array": {
      const out: JsonSchemaObject = {
        type: "array",
        items: nodeToJsonSchema(node.item, state),
      };
      if (node.min !== undefined) out.minItems = node.min;
      if (node.max !== undefined) out.maxItems = node.max;
      if (node.unique) out.uniqueItems = true;
      return out;
    }
    case "tuple": {
      const out: JsonSchemaObject = {
        type: "array",
        prefixItems: node.items.map((it) => nodeToJsonSchema(it, state)),
        minItems: node.items.length,
      };
      if (node.rest !== undefined) {
        out.items = nodeToJsonSchema(node.rest, state);
      } else {
        out.items = false;
        out.maxItems = node.items.length;
      }
      return out;
    }
    case "record": {
      const out: JsonSchemaObject = {
        type: "object",
        additionalProperties: nodeToJsonSchema(node.value, state),
      };
      if (!isUnconstrainedString(node.key)) {
        out.propertyNames = nodeToJsonSchema(node.key, state);
      }
      if (node.minProps !== undefined) out.minProperties = node.minProps;
      if (node.maxProps !== undefined) out.maxProperties = node.maxProps;
      return out;
    }
    case "map":
    case "set":
    case "blob":
    case "uint8array":
    case "instanceof":
      return {};
    case "union":
      return {
        anyOf: node.options.map((o) => nodeToJsonSchema(o, state)),
      };
    case "xor":
      return {
        oneOf: node.options.map((o) => nodeToJsonSchema(o, state)),
      };
    case "conditional": {
      const out: JsonSchemaObject = {
        if: nodeToJsonSchema(node.condition, state),
      };
      if (node.thenBranch !== undefined) {
        out.then = nodeToJsonSchema(node.thenBranch, state);
      }
      if (node.elseBranch !== undefined) {
        out.else = nodeToJsonSchema(node.elseBranch, state);
      }
      return out;
    }
    case "intersection":
      return {
        allOf: [nodeToJsonSchema(node.left, state), nodeToJsonSchema(node.right, state)],
      };
    case "refine":
      return nodeToJsonSchema(node.inner, state);
    case "codec":
      if (opts.side === "wire" && node.builtin !== undefined) {
        const wireSchema = getBuiltinCodecWireJsonSchema(node.builtin);
        if (wireSchema !== undefined) return wireSchema;
      }
      return nodeToJsonSchema(opts.side === "wire" ? node.wire : node.domain, state);
    case "transform":
      return nodeToJsonSchema(opts.side === "wire" ? node.inner : node.output, state);
    case "lazy": {
      const target = node.getter().__ir;
      const defName = resolveDefName(node.id, target, state);
      if (!Object.hasOwn(state.defs, defName) && !state.visiting.has(defName)) {
        state.visiting.add(defName);
        setSafeProp(
          state.defs,
          defName,
          applyMeta(nodeToJsonSchemaCore(target, state), target.meta),
        );
        state.visiting.delete(defName);
      }
      return { $ref: `#/$defs/${escapeJsonPointerSegment(defName)}` };
    }
    case "custom":
      return {};
    default: {
      const _: never = node;
      void _;
      return {};
    }
  }
}

export function toJsonSchema(schema: AnySchema, options?: JsonSchemaOptions): JsonSchemaObject {
  const side = options?.side ?? "wire";
  const state: ExportState = {
    opts: {
      side,
      target: jsonTarget(options?.target ?? "draft-2020-12"),
    },
    root: schema.__ir,
    hoisted: collectSharedHoistTargets(schema.__ir, side),
    defs: {},
    defTargets: new Map(),
    targetDefNames: new WeakMap(),
    visiting: new Set(),
  };
  const root = nodeToJsonSchema(schema.__ir, state);
  const out: JsonSchemaObject = {
    $schema: DRAFT_2020_12_URI,
    ...root,
  };
  if (Object.keys(state.defs).length > 0) {
    out.$defs = state.defs;
  }
  return out;
}
