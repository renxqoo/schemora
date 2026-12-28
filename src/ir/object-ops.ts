// Pure IR construction helpers for object and array schemas (zero prototype/runtime deps).
import type { ArrayNode, IRNode, ObjectNode, ObjectPropDef } from "./ast.ts";
import type { ArrayOptions, ObjectOptions, SchemaMeta } from "./options.ts";
import type { AnySchema, ObjectShape } from "./schema-types.ts";

export function mergeMeta(a?: SchemaMeta, b?: SchemaMeta): SchemaMeta | undefined {
  if (a === undefined) return b === undefined ? undefined : Object.freeze({ ...b });
  if (b === undefined) return a;
  return Object.freeze({ ...a, ...b });
}

export function assertNotNaNBounds(a: number | undefined, b?: number): void {
  if (Number.isNaN(a) || Number.isNaN(b)) throw new RangeError("Invalid bound");
}

// Optionality describes presence on the wire. Never move a default outside
// a transform or refinement. Decoding a missing field must run that chain.
function liftObjectPropOptional(node: IRNode): Pick<ObjectPropDef, "schema" | "optional"> {
  if (node.kind === "optional") {
    const inner = liftObjectPropOptional(node.inner).schema;
    const meta = mergeMeta(inner.meta, node.meta);
    const schema =
      meta !== undefined && meta !== inner.meta ? Object.freeze({ ...inner, meta }) : inner;
    return { schema, optional: true };
  }
  if (node.kind === "readonly" || node.kind === "refine" || node.kind === "transform") {
    const lifted = liftObjectPropOptional(node.inner);
    return {
      schema:
        lifted.schema === node.inner ? node : Object.freeze({ ...node, inner: lifted.schema }),
      optional: lifted.optional,
    };
  }
  return { schema: node, optional: node.kind === "default" };
}

function withoutPropertyDefault(node: IRNode): IRNode {
  if (node.kind === "default" || node.kind === "optional")
    return withoutPropertyDefault(node.inner);
  if (node.kind === "readonly" || node.kind === "refine" || node.kind === "transform") {
    const inner = withoutPropertyDefault(node.inner);
    if (inner !== node.inner) return Object.freeze({ ...node, inner });
  }
  return node;
}

export function objectProps(shape: ObjectShape): ObjectPropDef[] {
  return Object.keys(shape).map((key) =>
    Object.freeze({ key, ...liftObjectPropOptional(shape[key]!.__ir) }),
  );
}

export function objectNode(
  props: ObjectPropDef[],
  opts?: ObjectOptions,
  base?: ObjectNode,
): ObjectNode {
  assertNotNaNBounds(opts?.minProps, opts?.maxProps);
  return {
    kind: "object",
    props: Object.freeze(props),
    extraKeys: opts?.extraKeys ?? base?.extraKeys ?? "strip",
    ...(opts?.extraKeys !== undefined || base?.explicitExtraKeys
      ? { explicitExtraKeys: true }
      : {}),
    ...(opts?.minProps !== undefined ? { minProps: opts.minProps } : {}),
    ...(opts?.maxProps !== undefined ? { maxProps: opts.maxProps } : {}),
    ...(opts?.message !== undefined ? { message: opts.message } : {}),
  };
}

export function requireObject(schema: AnySchema): ObjectNode {
  if (schema.__ir.kind !== "object") throw new TypeError("Expected an object schema");
  return schema.__ir;
}

export function withExtraKeys(schema: AnySchema, extraKeys: ObjectNode["extraKeys"]): ObjectNode {
  return { ...requireObject(schema), extraKeys, explicitExtraKeys: true };
}

export function selectKeys(
  schema: AnySchema,
  keys: readonly string[],
  keep: boolean,
  opts?: ObjectOptions,
): ObjectNode {
  const base = requireObject(schema);
  const names = new Set(keys);
  const props = base.props.filter((p) => names.has(p.key) === keep);
  return objectNode(props, opts, base);
}

export function partialObject(schema: AnySchema, opts?: ObjectOptions): ObjectNode {
  const base = requireObject(schema);
  const props = base.props.map((p) =>
    Object.freeze({ key: p.key, schema: withoutPropertyDefault(p.schema), optional: true }),
  );
  return objectNode(props, opts, base);
}

export function extendObject(
  schema: AnySchema,
  extra: readonly ObjectPropDef[],
  opts?: ObjectOptions,
  policy?: ObjectNode,
): ObjectNode {
  const base = requireObject(schema);
  const props = new Map(base.props.map((p) => [p.key, p]));
  for (const prop of extra) props.set(prop.key, prop);
  return objectNode([...props.values()], opts, policy?.explicitExtraKeys ? policy : base);
}

export function arrayNode(item: IRNode, opts?: ArrayOptions): ArrayNode {
  const min = opts?.length ?? opts?.min;
  const max = opts?.length ?? opts?.max;
  assertNotNaNBounds(min, max);
  return {
    kind: "array",
    item,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    unique: opts?.unique === true,
    ...(opts?.message !== undefined ? { message: opts.message } : {}),
  };
}
