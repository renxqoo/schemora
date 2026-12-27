import { SchemaResources, UnsupportedJsonSchemaError, REFERENCE_KEYS } from "./references.ts";
import { refineWithDepth } from "../ir/builders.ts";
import { s } from "../schema/api.ts";
import type { EncodableSchema, ExtraKeysMode, Schema, StringOptions } from "../ir/nodes.ts";
import { deepEqual } from "../ref/helpers.ts";
import { applyUnevaluated, Scope, type Compiled } from "./evaluation.ts";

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
  "properties",
  "patternProperties",
  "required",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "items",
  "additionalItems",
  "prefixItems",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "anyOf",
  "allOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
]);

export interface FromJsonSchemaOptions {
  /** Retrieval URI of the input document for resolving relative references. */
  readonly baseUri?: string;
  /** Additional documents indexed by retrieval URI. No network requests are made. */
  readonly externalSchemas?: Readonly<Record<string, unknown>>;
  readonly validateFormats?: boolean;
  /** JSON Schema counts Unicode code points for minLength/maxLength instead of UTF-16 code units */
  readonly unicodeCodePointLength?: boolean;
}

function codePointLength(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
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
  const local = { scope, depth: ctx.depth };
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
  const { matches } = ctx.scope;
  const { refs } = entry;
  const keys = Object.keys(obj).filter((k) => !ANNOTATION_ONLY_KEYS.has(k));
  if (keys.length === 0) return s.unknown();

  if (refs.length === 1 && keys.length === 1) return fromJsonSchemaInner(refs[0], opts, ctx);

  // Standalone `anyOf`
  if (keys.length === 1 && keys[0] === "anyOf") {
    const branches = obj.anyOf;
    if (!Array.isArray(branches) || branches.length === 0) {
      throw new UnsupportedJsonSchemaError("Invalid anyOf");
    }
    const schemas = branches.map((b) => fromJsonSchemaInner(b, opts, ctx));
    if (schemas.length === 1) return schemas[0]!;
    return s.union(schemas as [EncodableSchema, EncodableSchema, ...EncodableSchema[]]);
  }

  // Standalone `oneOf` -> native s.xor IR!
  if (keys.length === 1 && keys[0] === "oneOf") {
    const branches = obj.oneOf;
    if (!Array.isArray(branches) || branches.length === 0) {
      throw new UnsupportedJsonSchemaError("Invalid oneOf");
    }
    const schemas = branches.map((b) => fromJsonSchemaInner(b, opts, ctx));
    if (schemas.length === 1) return schemas[0]!;
    return s.xor(schemas as [EncodableSchema, EncodableSchema, ...EncodableSchema[]]);
  }

  // Standalone `allOf` -> native s.intersection IR!
  if (keys.length === 1 && keys[0] === "allOf") {
    const branches = obj.allOf;
    if (!Array.isArray(branches) || branches.length === 0) {
      throw new UnsupportedJsonSchemaError("Invalid allOf");
    }
    const schemas = branches.map((b) => fromJsonSchemaInner(b, opts, ctx));
    let acc = schemas[0]!;
    for (let i = 1; i < schemas.length; i++) {
      acc = s.intersection(acc, schemas[i]!);
    }
    return acc;
  }

  // Standalone `const`
  if (keys.length === 1 && keys[0] === "const") {
    const val = obj.const;
    if (val === null) return s.null();
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      return s.literal(val);
    }
    return s.unknown().refine((x) => deepEqual(x, val), { id: "constEq" });
  }

  // Standalone `enum`
  if (keys.length === 1 && keys[0] === "enum") {
    const vals = obj.enum;
    if (!Array.isArray(vals)) {
      throw new UnsupportedJsonSchemaError("Invalid enum");
    }
    if (!vals.length) return s.never();
    if (vals.every((x) => typeof x === "string" || typeof x === "number")) {
      return s.enum(vals as [string | number, ...(string | number)[]]);
    }
    return s.unknown().refine((x) => vals.some((cand) => deepEqual(x, cand)), { id: "enumEq" });
  }

  const allJsonTypes = ["null", "boolean", "number", "string", "array", "object"] as const;
  let allowedTypes: readonly string[];
  if (typeof obj.type === "string") {
    allowedTypes = [obj.type];
  } else if (Array.isArray(obj.type)) {
    allowedTypes = obj.type as string[];
  } else {
    allowedTypes = allJsonTypes;
  }

  const hasArrayKw =
    obj.items !== undefined ||
    obj.prefixItems !== undefined ||
    obj.minItems !== undefined ||
    obj.maxItems !== undefined ||
    obj.uniqueItems !== undefined ||
    obj.contains !== undefined;

  const hasObjectKw =
    obj.properties !== undefined ||
    obj.patternProperties !== undefined ||
    obj.required !== undefined ||
    obj.additionalProperties !== undefined ||
    obj.minProperties !== undefined ||
    obj.maxProperties !== undefined ||
    obj.propertyNames !== undefined ||
    obj.dependencies !== undefined ||
    obj.dependentRequired !== undefined ||
    obj.dependentSchemas !== undefined;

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
      case "integer": {
        const numOpts: {
          int?: boolean;
          min?: number;
          max?: number;
          exclusiveMin?: number;
          exclusiveMax?: number;
          multipleOf?: number;
        } = {};
        if (t === "integer") numOpts.int = true;
        if (typeof obj.minimum === "number") numOpts.min = obj.minimum;
        if (typeof obj.maximum === "number") numOpts.max = obj.maximum;
        if (typeof obj.exclusiveMinimum === "number") numOpts.exclusiveMin = obj.exclusiveMinimum;
        if (typeof obj.exclusiveMaximum === "number") numOpts.exclusiveMax = obj.exclusiveMaximum;
        if (typeof obj.multipleOf === "number") numOpts.multipleOf = obj.multipleOf;
        // Older drafts use a boolean modifier on the adjacent bound.
        if (obj.exclusiveMinimum === true && numOpts.min !== undefined) {
          numOpts.exclusiveMin = numOpts.min;
          delete numOpts.min;
        }
        if (obj.exclusiveMaximum === true && numOpts.max !== undefined) {
          numOpts.exclusiveMax = numOpts.max;
          delete numOpts.max;
        }
        branchSchemas.push(s.number(numOpts));
        break;
      }
      case "string": {
        const strOpts: {
          min?: number;
          max?: number;
          pattern?: RegExp;
          format?: StringOptions["format"];
        } = {};
        const useCpLen = opts.unicodeCodePointLength === true;
        if (!useCpLen) {
          if (typeof obj.minLength === "number") strOpts.min = obj.minLength;
          if (typeof obj.maxLength === "number") strOpts.max = obj.maxLength;
        }
        if (typeof obj.pattern === "string") {
          strOpts.pattern = new RegExp(obj.pattern, "u");
        }
        if (opts.validateFormats && typeof obj.format === "string") {
          const fmtMap: Record<string, StringOptions["format"]> = {
            email: "email",
            uuid: "uuid",
            uri: "url",
            url: "url",
            date: "iso-date",
            "date-time": "iso-datetime",
            time: "iso-time",
            ipv4: "ipv4",
            ipv6: "ipv6",
            ulid: "ulid",
            base64: "base64",
            base64url: "base64url",
            jwt: "jwt",
            cuid2: "cuid2",
            nanoid: "nanoid",
            "hex-color": "hex-color",
            mac: "mac",
            e164: "e164",
            "ascii-id": "ascii-id",
          };
          const mapped = Object.hasOwn(fmtMap, obj.format) ? fmtMap[obj.format] : undefined;
          if (mapped === undefined) {
            throw new UnsupportedJsonSchemaError(`Unsupported format: ${obj.format}`);
          }
          strOpts.format = mapped;
        }
        let strSchema: Schema<string> = s.string(strOpts as StringOptions);
        if (useCpLen && typeof obj.minLength === "number") {
          const minL = obj.minLength;
          strSchema = strSchema.refine((x) => codePointLength(x) >= minL, { id: `cpMin_${minL}` });
        }
        if (useCpLen && typeof obj.maxLength === "number") {
          const maxL = obj.maxLength;
          strSchema = strSchema.refine((x) => codePointLength(x) <= maxL, { id: `cpMax_${maxL}` });
        }
        branchSchemas.push(strSchema);
        break;
      }
      case "array": {
        if (!hasArrayKw) {
          branchSchemas.push(s.array(s.unknown()));
          break;
        }
        // Tuple-form items scopes additionalItems to this schema object.
        const tuple = Array.isArray(obj.items);
        const prefix = tuple ? obj.items : obj.prefixItems;
        const tail = tuple ? obj.additionalItems : obj.items;
        entry.prefix = Array.isArray(prefix) ? prefix.length : 0;
        entry.hasTail = tail !== undefined;
        const minItems = typeof obj.minItems === "number" ? obj.minItems : undefined;
        const maxItems = typeof obj.maxItems === "number" ? obj.maxItems : undefined;
        const unique = obj.uniqueItems === true;

        let arrSchema: EncodableSchema;
        if (Array.isArray(prefix)) {
          const prefixSchemas = prefix.map((it) => childSchema(it, opts, ctx));
          const restSchema =
            tail === undefined
              ? s.unknown()
              : tail === false
                ? undefined
                : childSchema(tail, opts, ctx);
          let arrTyped = s.array(s.unknown(), {
            ...(minItems !== undefined ? { min: minItems } : {}),
            ...(maxItems !== undefined ? { max: maxItems } : {}),
            ...(unique ? { unique: true } : {}),
          });
          const restCheck = restSchema;
          const forbidExtra = tail === false;
          arrTyped = refineWithDepth(
            arrTyped,
            (arr, remaining) => {
              if (forbidExtra && arr.length > prefixSchemas.length) return false;
              const prefixLen = Math.min(arr.length, prefixSchemas.length);
              for (let i = 0; i < prefixLen; i++) {
                if (!matches(prefixSchemas[i]!, arr[i], remaining)) return false;
              }
              if (restCheck !== undefined && arr.length > prefixSchemas.length) {
                for (let i = prefixSchemas.length; i < arr.length; i++) {
                  if (!matches(restCheck, arr[i], remaining)) return false;
                }
              }
              return true;
            },
            { id: "prefixItems" },
          );
          arrSchema = arrTyped;
        } else {
          const itemSchema = tail !== undefined ? childSchema(tail, opts, ctx) : s.unknown();
          arrSchema = s.array(itemSchema, {
            ...(minItems !== undefined ? { min: minItems } : {}),
            ...(maxItems !== undefined ? { max: maxItems } : {}),
            ...(unique ? { unique: true } : {}),
          });
        }

        if (obj.contains !== undefined) {
          const containsSchema = childSchema(obj.contains, opts, ctx);
          if (ctx.scope.resources.containsEvaluatesItems(obj)) entry.contains = containsSchema;
          const minC = typeof obj.minContains === "number" ? obj.minContains : 1;
          const maxC = typeof obj.maxContains === "number" ? obj.maxContains : undefined;
          arrSchema = refineWithDepth(
            arrSchema as Schema<unknown[]>,
            (arr, remaining) => {
              let matched = 0;
              for (let i = 0; i < arr.length; i++) {
                if (matches(containsSchema, arr[i], remaining)) matched++;
              }
              if (matched < minC) return false;
              if (maxC !== undefined && matched > maxC) return false;
              return true;
            },
            { id: "contains" },
          );
        }

        branchSchemas.push(arrSchema);
        break;
      }
      case "object": {
        if (!hasObjectKw) {
          branchSchemas.push(s.record(s.string(), s.unknown()));
          break;
        }
        const propsObj =
          typeof obj.properties === "object" &&
          obj.properties !== null &&
          !Array.isArray(obj.properties)
            ? (obj.properties as Record<string, unknown>)
            : {};
        const reqSet = new Set<string>(
          Array.isArray(obj.required) ? (obj.required as string[]) : [],
        );
        const shape: Record<string, EncodableSchema> = {};
        const allKnown = new Set<string>([...Object.keys(propsObj), ...reqSet]);
        for (const k of allKnown) {
          const propSchema = Object.hasOwn(propsObj, k)
            ? childSchema(propsObj[k], opts, ctx)
            : s.unknown();
          const finalProp = reqSet.has(k) ? propSchema : (propSchema as Schema<unknown>).optional();
          if (k === "__proto__") {
            Object.defineProperty(shape, "__proto__", {
              value: finalProp,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          } else {
            shape[k] = finalProp;
          }
        }

        const patternEntries: { readonly re: RegExp; readonly schema: EncodableSchema }[] = [];
        if (
          typeof obj.patternProperties === "object" &&
          obj.patternProperties !== null &&
          !Array.isArray(obj.patternProperties)
        ) {
          for (const [pat, subRaw] of Object.entries(
            obj.patternProperties as Record<string, unknown>,
          )) {
            patternEntries.push({
              re: new RegExp(pat, "u"),
              schema: childSchema(subRaw, opts, ctx),
            });
          }
        }

        if (patternEntries.length) entry.patterns = patternEntries;
        const hasPatternProps = patternEntries.length > 0;
        const rejectAdditional = obj.additionalProperties === false;
        const extraValueSchema =
          typeof obj.additionalProperties === "object" && obj.additionalProperties !== null
            ? childSchema(obj.additionalProperties, opts, ctx)
            : undefined;

        // When patternProperties is present (or required has keys not in properties), handle additionalProperties explicitly
        const hasRequiredOutsideProps = [...reqSet].some((k) => !Object.hasOwn(propsObj, k));
        const extraMode: ExtraKeysMode =
          rejectAdditional && !hasPatternProps && !hasRequiredOutsideProps
            ? "reject"
            : "passthrough";

        const minProps = typeof obj.minProperties === "number" ? obj.minProperties : undefined;
        const maxProps = typeof obj.maxProperties === "number" ? obj.maxProperties : undefined;
        const propNameSchema =
          obj.propertyNames !== undefined ? childSchema(obj.propertyNames, opts, ctx) : undefined;

        let objSchema: Schema<
          Record<string, unknown>,
          Record<string, unknown>,
          true,
          false
        > = s.object(shape, {
          extraKeys: extraMode,
          ...(minProps !== undefined ? { minProps } : {}),
          ...(maxProps !== undefined ? { maxProps } : {}),
        });

        if (
          hasPatternProps ||
          extraValueSchema !== undefined ||
          (rejectAdditional && extraMode !== "reject")
        ) {
          const propKeys = new Set(Object.keys(propsObj));
          objSchema = refineWithDepth(
            objSchema,
            (rec, remaining) => {
              for (const k of Object.keys(rec)) {
                let matchedPattern = false;
                for (let i = 0; i < patternEntries.length; i++) {
                  const pe = patternEntries[i]!;
                  if (pe.re.test(k)) {
                    matchedPattern = true;
                    if (!matches(pe.schema, rec[k], remaining)) return false;
                  }
                }
                if (!propKeys.has(k) && !matchedPattern) {
                  if (rejectAdditional) return false;
                  if (
                    extraValueSchema !== undefined &&
                    !matches(extraValueSchema, rec[k], remaining)
                  ) {
                    return false;
                  }
                }
              }
              return true;
            },
            { id: "patternAndAdditionalProperties" },
          );
        }

        if (propNameSchema !== undefined) {
          const pnSchema = propNameSchema;
          objSchema = refineWithDepth(
            objSchema,
            (rec, remaining) => {
              for (const k of Object.keys(rec)) {
                if (!matches(pnSchema, k, remaining)) return false;
              }
              return true;
            },
            { id: "propertyNames" },
          );
        }

        const requiredDeps: [string, readonly string[]][] = [];
        const schemaDeps: [string, EncodableSchema][] = [];
        for (const keyword of ["dependencies", "dependentRequired", "dependentSchemas"] as const) {
          const deps = obj[keyword];
          if (deps === undefined) continue;
          if (!deps || typeof deps !== "object" || Array.isArray(deps))
            throw new UnsupportedJsonSchemaError(`Invalid ${keyword}`);
          for (const [trigger, rule] of Object.entries(deps as Record<string, unknown>)) {
            if (
              keyword === "dependentRequired" ||
              (keyword === "dependencies" && Array.isArray(rule))
            ) {
              if (!Array.isArray(rule) || !rule.every((x) => typeof x === "string"))
                throw new UnsupportedJsonSchemaError(`Invalid ${keyword} list`);
              requiredDeps.push([trigger, rule]);
            } else {
              schemaDeps.push([trigger, fromJsonSchemaInner(rule, opts, ctx)]);
            }
          }
        }
        if (requiredDeps.length) {
          objSchema = objSchema.refine(
            (rec) =>
              requiredDeps.every(
                ([key, required]) =>
                  !Object.hasOwn(rec, key) || required.every((k) => Object.hasOwn(rec, k)),
              ),
            { id: "dependentRequired" },
          );
        }
        if (schemaDeps.length) {
          objSchema = refineWithDepth(
            objSchema,
            (rec, remaining) =>
              schemaDeps.every(
                ([key, schema]) => !Object.hasOwn(rec, key) || matches(schema, rec, remaining),
              ),
            { id: "dependentSchemas" },
          );
        }
        branchSchemas.push(objSchema);
        break;
      }
      default:
        throw new UnsupportedJsonSchemaError(`Unknown JSON Schema type: ${t}`);
    }
  }

  let result: EncodableSchema =
    branchSchemas.length === 0
      ? s.never()
      : branchSchemas.length === 1
        ? branchSchemas[0]!
        : s.union(branchSchemas as [EncodableSchema, EncodableSchema, ...EncodableSchema[]]);

  for (const target of refs) {
    result = s.intersection(fromJsonSchemaInner(target, opts, ctx), result);
  }

  // Apply cross-type keywords (const, enum, anyOf, allOf, oneOf, not, if/then/else)
  if (obj.const !== undefined) {
    const val = obj.const;
    result = (result as Schema<unknown>).refine((x) => deepEqual(x, val), { id: "constEq" });
  }
  if (Array.isArray(obj.enum)) {
    const vals = obj.enum;
    result = (result as Schema<unknown>).refine((x) => vals.some((cand) => deepEqual(x, cand)), {
      id: "enumEq",
    });
  }
  if (Array.isArray(obj.anyOf)) {
    const branches = obj.anyOf.map((b) => fromJsonSchemaInner(b, opts, ctx));
    const unionSchema =
      branches.length === 0
        ? s.never()
        : branches.length === 1
          ? branches[0]!
          : s.union(branches as [EncodableSchema, EncodableSchema, ...EncodableSchema[]]);
    result = s.intersection(result, unionSchema);
  }
  if (Array.isArray(obj.allOf)) {
    for (const b of obj.allOf) {
      result = s.intersection(result, fromJsonSchemaInner(b, opts, ctx));
    }
  }
  if (Array.isArray(obj.oneOf)) {
    const branches = obj.oneOf.map((b) => fromJsonSchemaInner(b, opts, ctx));
    const xorSchema =
      branches.length === 0
        ? s.never()
        : branches.length === 1
          ? branches[0]!
          : s.xor(branches as [EncodableSchema, EncodableSchema, ...EncodableSchema[]]);
    result = s.intersection(result, xorSchema);
  }
  if (obj.not !== undefined) {
    const notSchema = fromJsonSchemaInner(obj.not, opts, ctx);
    result = refineWithDepth(
      result as Schema<unknown>,
      (x, remaining) => !matches(notSchema, x, remaining),
      { id: "not" },
    );
  }
  if (obj.if !== undefined) {
    const ifSchema = fromJsonSchemaInner(obj.if, opts, ctx);
    const thenSchema =
      obj.then !== undefined ? fromJsonSchemaInner(obj.then, opts, ctx) : undefined;
    const elseSchema =
      obj.else !== undefined ? fromJsonSchemaInner(obj.else, opts, ctx) : undefined;
    if (thenSchema !== undefined || elseSchema !== undefined) {
      const condSchema =
        thenSchema !== undefined && elseSchema !== undefined
          ? s.when(ifSchema, { then: thenSchema, else: elseSchema })
          : thenSchema !== undefined
            ? s.when(ifSchema, { then: thenSchema })
            : s.when(ifSchema, { else: elseSchema! });
      result = s.intersection(result, condSchema);
    }
  }

  return result;
}
