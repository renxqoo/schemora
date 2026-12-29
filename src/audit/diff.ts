import { classifyRootTags } from "../compiler/mid/decision-tree.ts";
import type { BlobNode, ExtraKeysMode, IRNode, ObjectNode } from "../ir/ast.ts";
import { isMimeCovered } from "../ir/mime.ts";
import {
  canAcceptUndefined,
  hasPropertyDefault,
  isNodePureIdentity,
  mayObjectExceedMaxProps,
} from "../ir/properties.ts";
import { patternKey } from "../ir/regex.ts";
import type { AnySchema } from "../ir/schema-types.ts";
import { diffAlternatives } from "./diff-alternatives.ts";
import {
  compareMaxBound,
  compareMinBound,
  compareNumberLower,
  compareNumberUpper,
  effectiveLower,
  effectiveUpper,
} from "./diff-bounds.ts";
import {
  changesMembership,
  createBranchKey,
  diffRouted,
  getNodeId,
  observing,
  projection,
  type DiffContext,
} from "./diff-context.ts";
import { joinPath, type SchemaChange, type SchemaDiff } from "./types.ts";

const EXTRA_KEYS_RANK: Record<ExtraKeysMode, number> = {
  reject: 0,
  strip: 1,
  passthrough: 2,
};

type PrimitiveKind =
  | "string"
  | "number"
  | "bigint"
  | "date"
  | "uint8array"
  | "literal"
  | "enum"
  | "instanceof"
  | "custom";

type CollectionKind = "array" | "tuple" | "record" | "map" | "set";

type WrapperOrCombinatorKind =
  | "optional"
  | "nullable"
  | "undefinable"
  | "default"
  | "catch"
  | "refine"
  | "transform"
  | "codec"
  | "union"
  | "xor"
  | "conditional"
  | "intersection";

type SameKindPair<K extends IRNode["kind"] = IRNode["kind"]> = {
  readonly [P in K]: {
    readonly kind: P;
    readonly before: Extract<IRNode, { readonly kind: P }>;
    readonly after: Extract<IRNode, { readonly kind: P }>;
  };
}[K];

function toSameKindPair(before: IRNode, after: IRNode): SameKindPair | undefined {
  if (before.kind !== after.kind) return undefined;
  return { kind: before.kind, before, after } as SameKindPair;
}

function unwrapReadonly(node: IRNode): IRNode {
  let cur = node;
  while (cur.kind === "readonly") cur = cur.inner;
  return cur;
}

function unwrapReadonlyWithMeta(node: IRNode): {
  readonly node: IRNode;
  readonly description: string | undefined;
  readonly deprecated: boolean;
} {
  let cur = node;
  let description = cur.meta?.description;
  let deprecated = cur.meta?.deprecated;
  while (cur.kind === "readonly") {
    cur = cur.inner;
    if (description === undefined) description = cur.meta?.description;
    if (deprecated === undefined) deprecated = cur.meta?.deprecated;
  }
  return { node: cur, description, deprecated: deprecated === true };
}

function diffCrossKind(
  before: IRNode,
  after: IRNode,
  path: string,
  loc: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent: boolean,
): void {
  if (after.kind === "union") {
    diffAlternatives(before, after, loc, out, ctx, diffNodes);
    return;
  }
  if (after.kind === "nullable" || after.kind === "undefinable") {
    const nullable = after.kind === "nullable";
    const tags = classifyRootTags(before, "wire");
    const mayBypass = tags.includes("any") || tags.includes(nullable ? "null" : "undefined");
    out.push(
      projection(
        {
          severity: "safe",
          path: loc,
          code: nullable ? "widened_nullable" : "widened_undefinable",
          message: `Widened type to accept ${nullable ? "null" : "undefined"}`,
        },
        ctx.observe !== "none" && mayBypass && !isNodePureIdentity(before, undefined),
      ),
    );
    diffNodes(before, after.inner, path, out, ctx);
    return;
  }
  if (before.kind === "nullable") {
    out.push({
      severity: "breaking",
      path: loc,
      code: "narrowed_nullable",
      message: "Removed null from accepted type",
    });
    diffNodes(before.inner, after, path, out, ctx);
    return;
  }
  if (after.kind === "default") {
    const replacesOldValue = wasAbsent || canAcceptUndefined(before);
    out.push(
      projection(
        {
          severity: after.isFactory && replacesOldValue ? "breaking" : "safe",
          path: loc,
          code: "added_default",
          message:
            after.isFactory && replacesOldValue
              ? "A new default factory can throw on undefined"
              : "Added default fallback value",
        },
        ctx.observe !== "none" && replacesOldValue,
      ),
    );
    diffNodes(before, after.inner, path, out, ctx);
    return;
  }
  if (before.kind === "default") {
    out.push({
      severity: "breaking",
      path: loc,
      code: "removed_default",
      message: "Removed default fallback value (input can no longer omit/pass undefined)",
    });
    diffNodes(before.inner, after, path, out, ctx);
    return;
  }
  if (before.kind === "literal" && after.kind === "enum") {
    const covered =
      typeof before.value !== "boolean" &&
      typeof before.value !== "bigint" &&
      after.values.includes(before.value);
    out.push({
      severity: covered ? "safe" : "breaking",
      path: loc,
      code: covered ? "widened_literal_to_enum" : "type_changed",
      message: covered
        ? `Widened literal ${JSON.stringify(before.value)} to enum [${after.values.map((v) => JSON.stringify(v)).join(", ")}]`
        : `Changed literal ${typeof before.value === "bigint" ? `${String(before.value)}n` : JSON.stringify(before.value)} to incompatible enum`,
    });
    return;
  }
  out.push({
    severity: "breaking",
    path: loc,
    code: "type_changed",
    message: `Changed type from '${before.kind}' to '${after.kind}'`,
  });
}

function diffPrimitives(pair: SameKindPair<PrimitiveKind>, loc: string, out: SchemaChange[]): void {
  switch (pair.kind) {
    case "string": {
      const { before, after } = pair;
      compareMinBound(before.min, after.min, loc, "minLength", out);
      compareMaxBound(before.max, after.max, loc, "maxLength", out);
      if (before.format !== after.format) {
        out.push({
          severity: after.format === undefined ? "safe" : "breaking",
          path: loc,
          code: "format_changed",
          message: `String format changed from ${before.format ?? "none"} to ${after.format ?? "none"}`,
        });
      }
      const bp = before.pattern ? patternKey(before.pattern) : undefined;
      const ap = after.pattern ? patternKey(after.pattern) : undefined;
      if (bp !== ap) {
        out.push({
          severity: ap === undefined ? "safe" : "breaking",
          path: loc,
          code: "pattern_changed",
          message: `String pattern changed from ${bp ?? "none"} to ${ap ?? "none"}`,
        });
      }
      for (const field of ["startsWith", "endsWith", "includes"] as const) {
        if (before[field] !== after[field]) {
          out.push({
            severity: after[field] === undefined ? "safe" : "breaking",
            path: loc,
            code: `${field}_changed`,
            message: `String ${field} changed from ${JSON.stringify(before[field] ?? null)} to ${JSON.stringify(after[field] ?? null)}`,
          });
        }
      }
      return;
    }
    case "number": {
      const { before, after } = pair;
      compareNumberLower(
        effectiveLower(before.min, before.exclusiveMin),
        effectiveLower(after.min, after.exclusiveMin),
        loc,
        out,
      );
      compareNumberUpper(
        effectiveUpper(before.max, before.exclusiveMax),
        effectiveUpper(after.max, after.exclusiveMax),
        loc,
        out,
      );
      if (before.finite !== after.finite) {
        out.push({
          severity: after.finite ? "breaking" : "safe",
          path: loc,
          code: "finite_changed",
          message: after.finite
            ? "Restricted number to finite values only (rejects Infinity)"
            : "Relaxed finite number constraint to allow Infinity",
        });
      }
      if (before.int !== after.int) {
        out.push({
          severity: after.int ? "breaking" : "safe",
          path: loc,
          code: "int_changed",
          message: after.int
            ? "Restricted number to integer only"
            : "Relaxed integer constraint to float",
        });
      }
      if (before.safeInt !== after.safeInt) {
        out.push({
          severity: after.safeInt ? "breaking" : "safe",
          path: loc,
          code: "safe_int_changed",
          message: after.safeInt
            ? "Restricted number to safe integer"
            : "Relaxed safe integer constraint",
        });
      }
      if (before.multipleOf !== after.multipleOf) {
        out.push({
          severity: after.multipleOf === undefined ? "safe" : "breaking",
          path: loc,
          code: "multiple_of_changed",
          message: `multipleOf changed from ${before.multipleOf ?? "none"} to ${after.multipleOf ?? "none"}`,
        });
      }
      return;
    }
    case "bigint":
      compareMinBound(pair.before.min, pair.after.min, loc, "min", out);
      compareMaxBound(pair.before.max, pair.after.max, loc, "max", out);
      return;
    case "date":
      compareMinBound(pair.before.min, pair.after.min, loc, "minDate", out);
      compareMaxBound(pair.before.max, pair.after.max, loc, "maxDate", out);
      return;
    case "uint8array":
      compareMinBound(pair.before.min, pair.after.min, loc, "min", out);
      compareMaxBound(pair.before.max, pair.after.max, loc, "max", out);
      return;
    case "literal":
      if (
        pair.before.value !== pair.after.value &&
        !(Number.isNaN(pair.before.value) && Number.isNaN(pair.after.value))
      ) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "literal_changed",
          message: `Literal value changed from ${String(pair.before.value)} to ${String(pair.after.value)}`,
        });
      }
      return;
    case "enum": {
      const { before, after } = pair;
      const bSet = new Set(before.values);
      const aSet = new Set(after.values);
      for (const v of before.values) {
        if (!aSet.has(v)) {
          out.push({
            severity: "breaking",
            path: loc,
            code: "removed_enum_value",
            message: `Removed allowed enum value ${JSON.stringify(v)}`,
          });
        }
      }
      for (const v of after.values) {
        if (!bSet.has(v)) {
          out.push({
            severity: "safe",
            path: loc,
            code: "added_enum_value",
            message: `Added allowed enum value ${JSON.stringify(v)}`,
          });
        }
      }
      return;
    }
    case "instanceof":
      if (pair.before.ctor !== pair.after.ctor) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "instanceof_changed",
          message: `instanceOf constructor changed from '${pair.before.name}' to '${pair.after.name}'`,
        });
      }
      return;
    case "custom":
      if (pair.before.name !== pair.after.name || pair.before.predicate !== pair.after.predicate) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "custom_changed",
          message: `Custom predicate changed from '${pair.before.name}' to '${pair.after.name}'`,
        });
      }
      return;
    default: {
      const _: never = pair;
      void _;
      return;
    }
  }
}

function diffBlob(before: BlobNode, after: BlobNode, loc: string, out: SchemaChange[]): void {
  if (before.file !== after.file) {
    out.push({
      severity: after.file ? "breaking" : "safe",
      path: loc,
      code: after.file ? "narrowed_blob_to_file" : "widened_file_to_blob",
      message: after.file ? "Narrowed Blob to require File" : "Widened File to accept any Blob",
    });
  }
  compareMinBound(before.minSize, after.minSize, loc, "minSize", out);
  compareMaxBound(before.maxSize, after.maxSize, loc, "maxSize", out);
  if (before.mime === undefined && after.mime !== undefined) {
    out.push({
      severity: "breaking",
      path: loc,
      code: "added_mime_restriction",
      message: `Added MIME restriction (${after.mime.join(", ")})`,
    });
  } else if (before.mime !== undefined && after.mime === undefined) {
    out.push({
      severity: "safe",
      path: loc,
      code: "removed_mime_restriction",
      message: "Removed MIME restriction",
    });
  } else if (before.mime !== undefined && after.mime !== undefined) {
    for (const m of before.mime) {
      if (!isMimeCovered(m, after.mime)) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "removed_mime_type",
          message: `Removed allowed MIME type ${JSON.stringify(m)}`,
        });
      }
    }
    for (const m of after.mime) {
      if (!isMimeCovered(m, before.mime)) {
        out.push({
          severity: "safe",
          path: loc,
          code: "added_mime_type",
          message: `Added allowed MIME type ${JSON.stringify(m)}`,
        });
      }
    }
  }
}

function diffObject(
  before: ObjectNode,
  after: ObjectNode,
  path: string,
  loc: string,
  out: SchemaChange[],
  ctx: DiffContext,
): void {
  const mayOverflow = mayObjectExceedMaxProps(after);
  // For a homogeneous unique array, deleting the newly retained keys
  // recovers each old projection. This argument applies only at this row.
  const extensionObserved = ctx.observe === "structure" || ctx.observe === "value";
  const childContext = ctx.observe === "uniqueRows" ? observing(ctx, "structure") : ctx;
  const restoresExtras = before.extraKeys === "strip" && after.extraKeys === "passthrough";
  const defaults = after.props.some((p) => hasPropertyDefault(p.schema));

  if (before.extraKeys !== after.extraKeys) {
    const tightened =
      EXTRA_KEYS_RANK[after.extraKeys] < EXTRA_KEYS_RANK[before.extraKeys] ||
      (restoresExtras && mayOverflow && defaults);
    out.push(
      projection(
        {
          severity: tightened ? "breaking" : "safe",
          path: loc,
          code: "extra_keys_changed",
          message: `extraKeys changed from '${before.extraKeys}' to '${after.extraKeys}'`,
        },
        (restoresExtras && extensionObserved) ||
          (after.extraKeys === "passthrough" && ctx.observe === "value"),
      ),
    );
  }
  compareMinBound(before.minProps, after.minProps, loc, "minProps", out);
  compareMaxBound(before.maxProps, after.maxProps, loc, "maxProps", out);

  const bMap = new Map(before.props.map((p) => [p.key, p]));
  const aMap = new Map(after.props.map((p) => [p.key, p]));
  const sharedKeys = after.props.filter((p) => bMap.has(p.key));
  if (before.props.filter((p) => aMap.has(p.key)).some((p, i) => p.key !== sharedKeys[i]!.key)) {
    out.push(
      projection(
        {
          severity: "safe",
          path: loc,
          code: "field_order_changed",
          message: "Field order may change the projected key order",
        },
        ctx.observe === "value",
      ),
    );
  }

  for (const [key, bp] of bMap) {
    const propPath = joinPath(path, key);
    const ap = aMap.get(key);
    if (ap === undefined) {
      out.push({
        severity: "breaking",
        path: propPath,
        code: bp.optional ? "removed_optional_field" : "removed_required_field",
        message: `Removed ${bp.optional ? "optional" : "required"} field '${key}'`,
      });
      continue;
    }
    if (bp.optional && !ap.optional) {
      out.push({
        severity: "breaking",
        path: propPath,
        code: "optional_to_required",
        message: `Field '${key}' changed from optional to required`,
      });
    } else if (!bp.optional && ap.optional) {
      out.push({
        severity: "safe",
        path: propPath,
        code: "required_to_optional",
        message: `Field '${key}' changed from required to optional`,
      });
    }
    const materializes =
      bp.optional && !hasPropertyDefault(bp.schema) && hasPropertyDefault(ap.schema);
    if (mayOverflow && materializes) {
      out.push({
        severity: "breaking",
        path: propPath,
        code: "default_size_changed",
        message: "Materializing a default may exceed maxProps",
      });
    }
    diffNodes(bp.schema, ap.schema, propPath, out, childContext, materializes);
  }

  for (const [key, ap] of aMap) {
    if (bMap.has(key)) continue;
    const propPath = joinPath(path, key);
    const field = unwrapReadonly(ap.schema);
    const materializes = hasPropertyDefault(field);
    // A newly declared key can be present with any value on an open wire.
    // A default also runs on absence, including any outer callbacks.
    const acceptsPresent =
      before.extraKeys === "reject" ||
      field.kind === "unknown" ||
      (field.kind === "catch" && !field.isFactory);
    const acceptsAbsent =
      ap.optional && (!materializes || (field.kind === "default" && !field.isFactory));
    const addsProjectedKey = materializes || (before.extraKeys === "strip" && defaults);
    const affectsOldValues =
      before.extraKeys === "passthrough"
        ? ctx.observe === "value" || (ctx.observe !== "none" && field.kind !== "unknown")
        : extensionObserved && (materializes || before.extraKeys === "strip");
    out.push(
      projection(
        {
          severity:
            acceptsPresent && acceptsAbsent && !(mayOverflow && addsProjectedKey)
              ? "safe"
              : "breaking",
          path: propPath,
          code: ap.optional ? "added_optional_field" : "added_required_field",
          message: `Added ${ap.optional ? "optional" : "required"} field '${key}'`,
        },
        affectsOldValues,
      ),
    );
  }
}

function diffCollections(
  pair: SameKindPair<CollectionKind>,
  loc: string,
  out: SchemaChange[],
  ctx: DiffContext,
): void {
  switch (pair.kind) {
    case "array": {
      const { before, after } = pair;
      compareMinBound(before.min, after.min, loc, "minItems", out);
      compareMaxBound(before.max, after.max, loc, "maxItems", out);
      if (before.unique !== after.unique) {
        out.push({
          severity: after.unique ? "breaking" : "safe",
          path: loc,
          code: "unique_changed",
          message: after.unique
            ? "Added unique items constraint"
            : "Removed unique items constraint",
        });
      }
      const checksPairs = after.unique && (before.max === undefined || before.max > 1);
      let itemContext = ctx;
      if (checksPairs && ctx.observe === "none") {
        const rows = before.item.kind === "object" && after.item.kind === "object";
        itemContext = { ...ctx, observe: rows ? "uniqueRows" : "structure" };
      }
      diffNodes(before.item, after.item, `${loc}[]`, out, itemContext);
      return;
    }
    case "tuple": {
      const { before, after } = pair;
      if (before.items.length !== after.items.length) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "tuple_length_changed",
          message: `Tuple length changed from ${before.items.length} to ${after.items.length}`,
        });
      }
      const minLen = Math.min(before.items.length, after.items.length);
      for (let i = 0; i < minLen; i++) {
        diffNodes(before.items[i]!, after.items[i]!, `${loc}[${i}]`, out, ctx);
      }
      if (before.rest !== undefined && after.rest !== undefined) {
        diffNodes(before.rest, after.rest, `${loc}[...rest]`, out, ctx);
      } else if (before.rest !== undefined && after.rest === undefined) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "removed_tuple_rest",
          message: "Removed tuple rest element",
        });
      } else if (before.rest === undefined && after.rest !== undefined) {
        out.push({
          severity: "safe",
          path: loc,
          code: "added_tuple_rest",
          message: "Added tuple rest element",
        });
      }
      return;
    }
    case "record": {
      const { before, after } = pair;
      if (Boolean(before.plainObject) !== Boolean(after.plainObject)) {
        out.push({
          severity: after.plainObject ? "breaking" : "safe",
          path: loc,
          code: after.plainObject
            ? "narrowed_record_to_plain_object"
            : "widened_record_from_plain_object",
          message: after.plainObject
            ? "Narrowed record to accept only plain objects"
            : "Widened plain-object record to accept any non-array object",
        });
      }
      compareMinBound(before.minProps, after.minProps, loc, "minProps", out);
      compareMaxBound(before.maxProps, after.maxProps, loc, "maxProps", out);
      diffNodes(
        before.key,
        after.key,
        `${loc}.<key>`,
        out,
        before.maxProps === undefined || before.maxProps > 1 ? observing(ctx, "structure") : ctx,
      );
      diffNodes(before.value, after.value, `${loc}.<value>`, out, ctx);
      return;
    }
    case "map": {
      const { before, after } = pair;
      compareMinBound(before.min, after.min, loc, "min", out);
      compareMaxBound(before.max, after.max, loc, "max", out);
      diffNodes(
        before.key,
        after.key,
        `${loc}.<key>`,
        out,
        (after.min ?? 0) > 1 ? observing(ctx, "structure") : ctx,
      );
      diffNodes(before.value, after.value, `${loc}.<value>`, out, ctx);
      return;
    }
    case "set": {
      const { before, after } = pair;
      compareMinBound(before.min, after.min, loc, "min", out);
      compareMaxBound(before.max, after.max, loc, "max", out);
      diffNodes(
        before.item,
        after.item,
        `${loc}.<item>`,
        out,
        (after.min ?? 0) > 1 ? observing(ctx, "structure") : ctx,
      );
      return;
    }
    default: {
      const _: never = pair;
      void _;
      return;
    }
  }
}

function diffWrappersAndCombinators(
  pair: SameKindPair<WrapperOrCombinatorKind>,
  path: string,
  loc: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent: boolean,
): void {
  switch (pair.kind) {
    case "optional":
    case "nullable":
    case "undefinable":
      diffNodes(pair.before.inner, pair.after.inner, path, out, ctx);
      return;
    case "default":
      if (!Object.is(pair.before.defaultValue, pair.after.defaultValue)) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "fallback_changed",
          message: "Changed fallback may affect refinements or uniqueness after decoding",
        });
      }
      diffNodes(pair.before.inner, pair.after.inner, path, out, ctx);
      return;
    case "catch":
      if (!Object.is(pair.before.fallbackValue, pair.after.fallbackValue)) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "fallback_changed",
          message: "Changed fallback may affect refinements or uniqueness after decoding",
        });
      }
      diffRouted(pair.before.inner, pair.after.inner, path, out, ctx, diffNodes);
      return;
    case "refine":
      if (pair.before.check.fn !== pair.after.check.fn) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "refine_changed",
          message: `Refinement predicate changed from '${pair.before.check.id}' to '${pair.after.check.id}'`,
        });
      }
      diffNodes(pair.before.inner, pair.after.inner, path, out, observing(ctx, "value"), wasAbsent);
      return;
    case "transform": {
      const { before, after } = pair;
      if (
        before.builtin !== after.builtin ||
        (before.builtin === undefined && before.fn !== after.fn)
      ) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "transform_changed",
          message: `Transform function changed from '${before.name}' to '${after.name}'`,
        });
      }
      diffNodes(before.inner, after.inner, path, out, observing(ctx, "value"), wasAbsent);
      diffNodes(before.output, after.output, path, out, ctx);
      return;
    }
    case "codec": {
      const { before, after } = pair;
      if (
        before.name !== after.name ||
        before.builtin !== after.builtin ||
        (before.builtin === undefined &&
          (before.decode !== after.decode || before.encode !== after.encode))
      ) {
        out.push({
          severity: "breaking",
          path: loc,
          code: "codec_changed",
          message:
            before.name === after.name
              ? `Codec '${after.name}' implementation changed`
              : `Codec changed from '${before.name}' to '${after.name}'`,
        });
      }
      diffNodes(before.wire, after.wire, path, out, observing(ctx, "value"));
      diffNodes(before.domain, after.domain, path, out, ctx);
      return;
    }
    case "union":
    case "xor":
      diffAlternatives(pair.before, pair.after, loc, out, ctx, diffNodes);
      return;
    case "conditional": {
      const { before, after } = pair;
      // Any change to condition (even relaxing!) can route previously-valid inputs into the opposite branch.
      const condChanges: SchemaChange[] = [];
      diffNodes(before.condition, after.condition, `${loc}<if>`, condChanges, {
        ...ctx,
        observe: "none",
        routed: false,
      });
      for (const ch of condChanges) {
        if (ch.severity !== "info" && changesMembership(ch)) {
          out.push({
            severity: "breaking",
            path: ch.path,
            code: "conditional_condition_changed",
            message: `Conditional predicate changed (may re-route inputs between then/else): ${ch.message}`,
          });
        } else {
          out.push(ch);
        }
      }
      if (before.thenBranch !== undefined && after.thenBranch !== undefined) {
        diffNodes(before.thenBranch, after.thenBranch, `${loc}<then>`, out, ctx);
      } else if (before.thenBranch !== after.thenBranch) {
        out.push({
          severity: "breaking",
          path: `${loc}<then>`,
          code: "conditional_branch_changed",
          message: "Conditional 'then' branch was added or removed",
        });
      }
      if (before.elseBranch !== undefined && after.elseBranch !== undefined) {
        diffNodes(before.elseBranch, after.elseBranch, `${loc}<else>`, out, ctx);
      } else if (before.elseBranch !== after.elseBranch) {
        out.push({
          severity: "breaking",
          path: `${loc}<else>`,
          code: "conditional_branch_changed",
          message: "Conditional 'else' branch was added or removed",
        });
      }
      return;
    }
    case "intersection":
      diffNodes(pair.before.left, pair.after.left, `${loc}&L`, out, observing(ctx, "structure"));
      diffNodes(pair.before.right, pair.after.right, `${loc}&R`, out, observing(ctx, "structure"));
      return;
    default: {
      const _: never = pair;
      void _;
      return;
    }
  }
}

function compareNodes(
  rawBefore: IRNode,
  rawAfter: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent = false,
): void {
  const loc = path.length > 0 ? path : "<root>";
  const beforeInfo = unwrapReadonlyWithMeta(rawBefore);
  const afterInfo = unwrapReadonlyWithMeta(rawAfter);
  const before = beforeInfo.node;
  const after = afterInfo.node;

  if (beforeInfo.description !== afterInfo.description) {
    out.push({
      severity: "info",
      path: loc,
      code: "meta_changed",
      message: `Description changed from ${JSON.stringify(beforeInfo.description ?? null)} to ${JSON.stringify(afterInfo.description ?? null)}`,
    });
  }
  if (beforeInfo.deprecated !== afterInfo.deprecated) {
    out.push({
      severity: "info",
      path: loc,
      code: "meta_changed",
      message: afterInfo.deprecated ? "Marked as deprecated" : "Removed deprecated flag",
    });
  }

  // Scoped cycle-safe lazy resolution (backtracks activePairs so sibling fields are never skipped!)
  if (before.kind === "lazy" || after.kind === "lazy") {
    // Re-entering through a fallback or a different observer changes which
    // widenings matter. Each node pair has only finitely many such contexts.
    const pairKey = `${getNodeId(ctx, before)}->${getNodeId(ctx, after)}:${ctx.observe}:${ctx.routed}`;
    if (ctx.activePairs.has(pairKey)) return;
    ctx.activePairs.add(pairKey);
    try {
      const bNext = before.kind === "lazy" ? before.getter().__ir : before;
      const aNext = after.kind === "lazy" ? after.getter().__ir : after;
      diffNodes(bNext, aNext, path, out, ctx);
    } finally {
      ctx.activePairs.delete(pairKey);
    }
    return;
  }

  const pair = toSameKindPair(before, after);
  if (pair === undefined) {
    diffCrossKind(before, after, path, loc, out, ctx, wasAbsent);
    return;
  }

  switch (pair.kind) {
    case "string":
    case "number":
    case "bigint":
    case "date":
    case "uint8array":
    case "literal":
    case "enum":
    case "instanceof":
    case "custom":
      diffPrimitives(pair, loc, out);
      return;
    case "blob":
      diffBlob(pair.before, pair.after, loc, out);
      return;
    case "object":
      diffObject(pair.before, pair.after, path, loc, out, ctx);
      return;
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
      diffCollections(pair, loc, out, ctx);
      return;
    case "optional":
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "refine":
    case "transform":
    case "codec":
    case "union":
    case "xor":
    case "conditional":
    case "intersection":
      diffWrappersAndCombinators(pair, path, loc, out, ctx, wasAbsent);
      return;
    case "boolean":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "never":
    case "readonly":
    case "lazy":
      return;
    default: {
      const _: never = pair;
      void _;
      return;
    }
  }
}

function diffNodes(
  rawBefore: IRNode,
  rawAfter: IRNode,
  path: string,
  out: SchemaChange[],
  ctx: DiffContext,
  wasAbsent = false,
): void {
  if (rawBefore === rawAfter) return;
  // A comparison within an active lazy cycle may rely on an ancestor.
  if (ctx.activePairs.size) {
    compareNodes(rawBefore, rawAfter, path, out, ctx, wasAbsent);
    return;
  }
  const pair = `${getNodeId(ctx, rawBefore)}->${getNodeId(ctx, rawAfter)}`;
  if (ctx.unchanged.has(pair)) return;
  const start = out.length;
  compareNodes(rawBefore, rawAfter, path, out, ctx, wasAbsent);
  if (out.length === start) ctx.unchanged.add(pair);
}

export function diffSchemas(before: AnySchema, after: AnySchema): SchemaDiff {
  const changes: SchemaChange[] = [];
  const ctx: DiffContext = {
    branchKey: createBranchKey(),
    unchanged: new Set(),
    nodeIds: new Map(),
    observe: "none",
    routed: false,
    activePairs: new Set<string>(),
  };
  diffNodes(before.__ir, after.__ir, "", changes, ctx);

  const breaking = changes.filter((c) => c.severity === "breaking");
  const safe = changes.filter((c) => c.severity === "safe");
  const info = changes.filter((c) => c.severity === "info");

  const summary =
    changes.length === 0
      ? "NO CHANGES DETECTED"
      : `${breaking.length === 0 ? "COMPATIBLE" : "BREAKING"}: ${breaking.length} breaking, ${safe.length} safe, ${info.length} info\n` +
        changes.map((c) => `[${c.severity.toUpperCase()}] ${c.path}: ${c.message}`).join("\n");

  return {
    compatible: breaking.length === 0,
    breaking,
    safe,
    info,
    changes,
    summary,
  };
}
