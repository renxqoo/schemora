import {
  jsonTarget,
  type JsonSchemaObject,
  type JsonSchemaOptions,
} from "../core/json-schema-types.ts";
import { getBuiltinCodecWireJsonSchema } from "../ir/builtin-codecs.ts";
import { BUILTIN_FORMAT_META } from "../ir/format-patterns.ts";
import { hasPropertyDefault, isUnconstrainedString } from "../ir/properties.ts";
import { escapeRegexLiteral, scopedPattern } from "../ir/regex.ts";
import type { AnySchema, IRNode, SchemaMeta } from "../ir/nodes.ts";
import { setSafeProp } from "../runtime/helpers.ts";
import { DRAFT_2020_12_URI, escapeJsonPointerSegment } from "./shared.ts";

export type { JsonSchemaObject, JsonSchemaOptions };

const META_ONLY_KEYS = new Set(["$id", "title", "description", "examples", "deprecated"]);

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
    target.examples = [...meta.examples];
  }
  if (meta.deprecated === true) target.deprecated = true;
  return target;
}

function nodeToJsonSchema(
  node: IRNode,
  opts: Required<JsonSchemaOptions>,
  defs: Record<string, JsonSchemaObject>,
  visiting: Set<string>,
): JsonSchemaObject {
  return applyMeta(nodeToJsonSchemaCore(node, opts, defs, visiting), node.meta);
}

function nodeToJsonSchemaCore(
  node: IRNode,
  opts: Required<JsonSchemaOptions>,
  defs: Record<string, JsonSchemaObject>,
  visiting: Set<string>,
): JsonSchemaObject {
  switch (node.kind) {
    case "string": {
      const out: JsonSchemaObject = { type: "string" };
      if (node.min !== undefined) out.minLength = node.min;
      if (node.max !== undefined) out.maxLength = node.max;
      const patterns: string[] = [];
      if (node.pattern !== undefined)
        patterns.push("parts" in node.pattern ? node.pattern.source : scopedPattern(node.pattern));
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
      const out: JsonSchemaObject = { type: node.int || node.safeInt ? "integer" : "number" };
      if (node.min !== undefined) out.minimum = node.min;
      if (node.max !== undefined) out.maximum = node.max;
      if (node.safeInt) {
        out.minimum = Math.max(node.min ?? -Infinity, Number.MIN_SAFE_INTEGER);
        out.maximum = Math.min(node.max ?? Infinity, Number.MAX_SAFE_INTEGER);
      }
      if (node.exclusiveMin !== undefined) out.exclusiveMinimum = node.exclusiveMin;
      if (node.exclusiveMax !== undefined) out.exclusiveMaximum = node.exclusiveMax;
      if (node.multipleOf !== undefined) out.multipleOf = node.multipleOf;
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
      if (node.min !== undefined) out.minimum = Number(node.min);
      if (node.max !== undefined) out.maximum = Number(node.max);
      return out;
    }
    case "date":
      return { type: "string", format: "date-time" };
    case "symbol":
      return {};
    case "literal":
      return { const: typeof node.value === "bigint" ? Number(node.value) : node.value };
    case "enum":
      return { enum: [...node.values] };
    case "optional":
    case "catch":
    case "readonly":
      return nodeToJsonSchema(node.inner, opts, defs, visiting);
    case "default": {
      const inner = nodeToJsonSchema(node.inner, opts, defs, visiting);
      if (!node.isFactory && node.defaultValue !== undefined) {
        return { ...inner, default: node.defaultValue };
      }
      return inner;
    }
    case "nullable":
      return {
        anyOf: [nodeToJsonSchema(node.inner, opts, defs, visiting), { type: "null" }],
      };
    case "undefinable":
      return nodeToJsonSchema(node.inner, opts, defs, visiting);
    case "object": {
      const properties: Record<string, JsonSchemaObject> = {};
      const required: string[] = [];
      for (const prop of node.props) {
        const propSchema = nodeToJsonSchema(prop.schema, opts, defs, visiting);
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
        items: nodeToJsonSchema(node.item, opts, defs, visiting),
      };
      if (node.min !== undefined) out.minItems = node.min;
      if (node.max !== undefined) out.maxItems = node.max;
      if (node.unique) out.uniqueItems = true;
      return out;
    }
    case "tuple": {
      const out: JsonSchemaObject = {
        type: "array",
        prefixItems: node.items.map((it) => nodeToJsonSchema(it, opts, defs, visiting)),
        minItems: node.items.length,
      };
      if (node.rest !== undefined) {
        out.items = nodeToJsonSchema(node.rest, opts, defs, visiting);
      } else {
        out.items = false;
        out.maxItems = node.items.length;
      }
      return out;
    }
    case "record": {
      const out: JsonSchemaObject = {
        type: "object",
        additionalProperties: nodeToJsonSchema(node.value, opts, defs, visiting),
      };
      if (!isUnconstrainedString(node.key)) {
        out.propertyNames = nodeToJsonSchema(node.key, opts, defs, visiting);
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
        anyOf: node.options.map((o) => nodeToJsonSchema(o, opts, defs, visiting)),
      };
    case "xor":
      return {
        oneOf: node.options.map((o) => nodeToJsonSchema(o, opts, defs, visiting)),
      };
    case "conditional": {
      const out: JsonSchemaObject = {
        if: nodeToJsonSchema(node.condition, opts, defs, visiting),
      };
      if (node.thenBranch !== undefined) {
        out.then = nodeToJsonSchema(node.thenBranch, opts, defs, visiting);
      }
      if (node.elseBranch !== undefined) {
        out.else = nodeToJsonSchema(node.elseBranch, opts, defs, visiting);
      }
      return out;
    }
    case "intersection":
      return {
        allOf: [
          nodeToJsonSchema(node.left, opts, defs, visiting),
          nodeToJsonSchema(node.right, opts, defs, visiting),
        ],
      };
    case "refine":
      return nodeToJsonSchema(node.inner, opts, defs, visiting);
    case "codec":
      if (opts.side === "wire" && node.builtin !== undefined) {
        const wireSchema = getBuiltinCodecWireJsonSchema(node.builtin);
        if (wireSchema !== undefined) return wireSchema;
      }
      return nodeToJsonSchema(opts.side === "wire" ? node.wire : node.domain, opts, defs, visiting);
    case "transform":
      return nodeToJsonSchema(
        opts.side === "wire" ? node.inner : node.output,
        opts,
        defs,
        visiting,
      );
    case "lazy": {
      if (!Object.hasOwn(defs, node.id) && !visiting.has(node.id)) {
        visiting.add(node.id);
        setSafeProp(defs, node.id, nodeToJsonSchema(node.getter().__ir, opts, defs, visiting));
        visiting.delete(node.id);
      }
      return { $ref: `#/$defs/${escapeJsonPointerSegment(node.id)}` };
    }
    case "custom":
      return {};
  }
}

export function toJsonSchema(schema: AnySchema, options?: JsonSchemaOptions): JsonSchemaObject {
  const opts: Required<JsonSchemaOptions> = {
    side: options?.side ?? "wire",
    target: jsonTarget(options?.target ?? "draft-2020-12"),
  };
  const defs: Record<string, JsonSchemaObject> = {};
  const root = nodeToJsonSchema(schema.__ir, opts, defs, new Set());
  const out: JsonSchemaObject = {
    $schema: DRAFT_2020_12_URI,
    ...root,
  };
  if (Object.keys(defs).length > 0) {
    out.$defs = defs;
  }
  return out;
}
