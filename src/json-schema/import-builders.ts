import { setSafeProp } from "../core/utils.ts";
import type { ExtraKeysMode } from "../ir/ast.ts";
import { refineWithDepth } from "../ir/builders.ts";
import type { StringOptions } from "../ir/options.ts";
import type { EncodableSchema, Schema } from "../ir/schema-types.ts";
import { deepEqual } from "../runtime/equality.ts";
import { s } from "../schema/api.ts";
import { UnsupportedJsonSchemaError } from "./references.ts";
import type { Compiled, Scope } from "./scope.ts";
import { JSON_SCHEMA_TO_IR_FORMAT } from "./shared.ts";

export interface StringBuildOptions {
  readonly validateFormats?: boolean;
  readonly unicodeCodePointLength?: boolean;
}

export interface BuildContext {
  readonly scope: Scope;
  readonly opts: StringBuildOptions;
  readonly compileSame: (raw: unknown) => EncodableSchema;
  readonly compileChild: (raw: unknown) => EncodableSchema;
}

function compileUnicodeRegex(
  pattern: string,
  compile: (source: string, flags: string) => RegExp,
): RegExp {
  return compile(pattern, "u");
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

function requireSchemaArray(value: unknown, keyword: "anyOf" | "oneOf" | "allOf"): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new UnsupportedJsonSchemaError(`Invalid ${keyword}`);
  }
  return value;
}

function requireEnumArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new UnsupportedJsonSchemaError("Invalid enum");
  }
  return value;
}

export function unionOf(schemas: readonly EncodableSchema[]): EncodableSchema {
  if (schemas.length === 0) return s.never();
  if (schemas.length === 1) return schemas[0]!;
  const [first, second, ...rest] = schemas;
  return s.union([first!, second!, ...rest]);
}

export function xorOf(schemas: readonly EncodableSchema[]): EncodableSchema {
  if (schemas.length === 0) return s.never();
  if (schemas.length === 1) return schemas[0]!;
  const [first, second, ...rest] = schemas;
  return s.xor([first!, second!, ...rest]);
}

export function buildStandaloneCombinator(
  keyword: string,
  obj: Record<string, unknown>,
  ctx: BuildContext,
): EncodableSchema | undefined {
  switch (keyword) {
    case "anyOf":
      return unionOf(requireSchemaArray(obj.anyOf, "anyOf").map((b) => ctx.compileSame(b)));
    case "oneOf":
      return xorOf(requireSchemaArray(obj.oneOf, "oneOf").map((b) => ctx.compileSame(b)));
    case "allOf": {
      const schemas = requireSchemaArray(obj.allOf, "allOf").map((b) => ctx.compileSame(b));
      let acc = schemas[0]!;
      for (let i = 1; i < schemas.length; i++) {
        acc = s.intersection(acc, schemas[i]!);
      }
      return acc;
    }
    case "const": {
      const val = obj.const;
      if (val === null) return s.null();
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        return s.literal(val);
      }
      return s.unknown().refine((x) => deepEqual(x, val), { id: "constEq" });
    }
    case "enum": {
      const vals = requireEnumArray(obj.enum);
      if (!vals.length) return s.never();
      if (vals.every((x): x is string | number => typeof x === "string" || typeof x === "number")) {
        const [first, ...rest] = vals;
        return s.enum([first!, ...rest]);
      }
      return s.unknown().refine((x) => vals.some((cand) => deepEqual(x, cand)), { id: "enumEq" });
    }
    default:
      return undefined;
  }
}

export function buildNumberSchema(
  obj: Record<string, unknown>,
  isInteger: boolean,
): EncodableSchema {
  const numOpts: {
    int?: boolean;
    min?: number;
    max?: number;
    exclusiveMin?: number;
    exclusiveMax?: number;
    multipleOf?: number;
  } = {};
  if (isInteger) numOpts.int = true;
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
  return s.number(numOpts);
}

export function buildStringSchema(
  obj: Record<string, unknown>,
  opts: StringBuildOptions,
): EncodableSchema {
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
    strOpts.pattern = compileUnicodeRegex(obj.pattern, RegExp);
  }
  if (opts.validateFormats && typeof obj.format === "string") {
    const mapped = Object.hasOwn(JSON_SCHEMA_TO_IR_FORMAT, obj.format)
      ? JSON_SCHEMA_TO_IR_FORMAT[obj.format]
      : undefined;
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
  return strSchema;
}

export function buildArraySchema(
  obj: Record<string, unknown>,
  ctx: BuildContext,
  entry: Compiled,
): EncodableSchema {
  const hasArrayKw =
    obj.items !== undefined ||
    obj.prefixItems !== undefined ||
    obj.minItems !== undefined ||
    obj.maxItems !== undefined ||
    obj.uniqueItems !== undefined ||
    obj.contains !== undefined;
  if (!hasArrayKw) return s.array(s.unknown());

  const { matches } = ctx.scope;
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
    const prefixSchemas = prefix.map((it) => ctx.compileChild(it));
    const restSchema =
      tail === undefined ? s.unknown() : tail === false ? undefined : ctx.compileChild(tail);
    let arrTyped = s.array(s.unknown(), {
      ...(minItems !== undefined ? { min: minItems } : {}),
      ...(maxItems !== undefined ? { max: maxItems } : {}),
      ...(unique ? { unique: true } : {}),
    });
    const restCheck = restSchema;
    const forbidExtra = tail === false;
    arrTyped = refineWithDepth(
      arrTyped,
      (arr, remaining) =>
        matches.withMatchCache(() => {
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
        }),
      { id: "prefixItems" },
    );
    arrSchema = arrTyped;
  } else {
    const itemSchema = tail !== undefined ? ctx.compileChild(tail) : s.unknown();
    arrSchema = s.array(itemSchema, {
      ...(minItems !== undefined ? { min: minItems } : {}),
      ...(maxItems !== undefined ? { max: maxItems } : {}),
      ...(unique ? { unique: true } : {}),
    });
  }

  if (obj.contains !== undefined) {
    const containsSchema = ctx.compileChild(obj.contains);
    if (ctx.scope.resources.containsEvaluatesItems(obj)) entry.contains = containsSchema;
    const minC = typeof obj.minContains === "number" ? obj.minContains : 1;
    const maxC = typeof obj.maxContains === "number" ? obj.maxContains : undefined;
    arrSchema = refineWithDepth(
      arrSchema as Schema<unknown[]>,
      (arr, remaining) =>
        matches.withMatchCache(() => {
          let matched = 0;
          for (let i = 0; i < arr.length; i++) {
            if (matches(containsSchema, arr[i], remaining)) matched++;
          }
          if (matched < minC) return false;
          if (maxC !== undefined && matched > maxC) return false;
          return true;
        }),
      { id: "contains" },
    );
  }

  return arrSchema;
}

export function buildObjectSchema(
  obj: Record<string, unknown>,
  ctx: BuildContext,
  entry: Compiled,
): EncodableSchema {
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
  if (!hasObjectKw) return s.record(s.string(), s.unknown());

  const { matches } = ctx.scope;
  const propsObj =
    typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, unknown>)
      : {};
  const reqSet = new Set<string>(Array.isArray(obj.required) ? (obj.required as string[]) : []);
  const shape: Record<string, EncodableSchema> = {};
  const allKnown = new Set<string>([...Object.keys(propsObj), ...reqSet]);
  for (const k of allKnown) {
    const propSchema = Object.hasOwn(propsObj, k) ? ctx.compileChild(propsObj[k]) : s.unknown();
    const finalProp = reqSet.has(k) ? propSchema : (propSchema as Schema<unknown>).optional();
    setSafeProp(shape, k, finalProp);
  }

  const patternEntries: { readonly re: RegExp; readonly schema: EncodableSchema }[] = [];
  if (
    typeof obj.patternProperties === "object" &&
    obj.patternProperties !== null &&
    !Array.isArray(obj.patternProperties)
  ) {
    for (const [pat, subRaw] of Object.entries(obj.patternProperties as Record<string, unknown>)) {
      patternEntries.push({
        re: compileUnicodeRegex(pat, RegExp),
        schema: ctx.compileChild(subRaw),
      });
    }
  }

  if (patternEntries.length) entry.patterns = patternEntries;
  const hasPatternProps = patternEntries.length > 0;
  const rejectAdditional = obj.additionalProperties === false;
  const extraValueSchema =
    typeof obj.additionalProperties === "object" && obj.additionalProperties !== null
      ? ctx.compileChild(obj.additionalProperties)
      : undefined;

  // When patternProperties is present (or required has keys not in properties), handle additionalProperties explicitly
  const hasRequiredOutsideProps = [...reqSet].some((k) => !Object.hasOwn(propsObj, k));
  const extraMode: ExtraKeysMode =
    rejectAdditional && !hasPatternProps && !hasRequiredOutsideProps ? "reject" : "passthrough";

  const minProps = typeof obj.minProperties === "number" ? obj.minProperties : undefined;
  const maxProps = typeof obj.maxProperties === "number" ? obj.maxProperties : undefined;
  const propNameSchema =
    obj.propertyNames !== undefined ? ctx.compileChild(obj.propertyNames) : undefined;

  let objSchema: Schema<Record<string, unknown>, Record<string, unknown>, true, false> = s.object(
    shape,
    {
      extraKeys: extraMode,
      ...(minProps !== undefined ? { minProps } : {}),
      ...(maxProps !== undefined ? { maxProps } : {}),
    },
  );

  if (
    hasPatternProps ||
    extraValueSchema !== undefined ||
    (rejectAdditional && extraMode !== "reject")
  ) {
    const propKeys = new Set(Object.keys(propsObj));
    objSchema = refineWithDepth(
      objSchema,
      (rec, remaining) =>
        matches.withMatchCache(() => {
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
              if (extraValueSchema !== undefined && !matches(extraValueSchema, rec[k], remaining)) {
                return false;
              }
            }
          }
          return true;
        }),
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
      if (keyword === "dependentRequired" || (keyword === "dependencies" && Array.isArray(rule))) {
        if (!Array.isArray(rule) || !rule.every((x) => typeof x === "string"))
          throw new UnsupportedJsonSchemaError(`Invalid ${keyword} list`);
        requiredDeps.push([trigger, rule]);
      } else {
        schemaDeps.push([trigger, ctx.compileSame(rule)]);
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
        matches.withMatchCache(() =>
          schemaDeps.every(
            ([key, schema]) => !Object.hasOwn(rec, key) || matches(schema, rec, remaining),
          ),
        ),
      { id: "dependentSchemas" },
    );
  }
  return objSchema;
}

export function buildCombinators(
  obj: Record<string, unknown>,
  base: EncodableSchema,
  ctx: BuildContext,
): EncodableSchema {
  const { matches } = ctx.scope;
  let result = base;

  if (obj.const !== undefined) {
    const val = obj.const;
    result = (result as Schema<unknown>).refine((x) => deepEqual(x, val), { id: "constEq" });
  }
  if (obj.enum !== undefined) {
    const vals = requireEnumArray(obj.enum);
    result = (result as Schema<unknown>).refine((x) => vals.some((cand) => deepEqual(x, cand)), {
      id: "enumEq",
    });
  }
  if (obj.anyOf !== undefined) {
    const branches = requireSchemaArray(obj.anyOf, "anyOf").map((b) => ctx.compileSame(b));
    result = s.intersection(result, unionOf(branches));
  }
  if (obj.allOf !== undefined) {
    for (const b of requireSchemaArray(obj.allOf, "allOf")) {
      result = s.intersection(result, ctx.compileSame(b));
    }
  }
  if (obj.oneOf !== undefined) {
    const branches = requireSchemaArray(obj.oneOf, "oneOf").map((b) => ctx.compileSame(b));
    result = s.intersection(result, xorOf(branches));
  }
  if (obj.not !== undefined) {
    const notSchema = ctx.compileSame(obj.not);
    result = refineWithDepth(
      result as Schema<unknown>,
      (x, remaining) => !matches(notSchema, x, remaining),
      { id: "not" },
    );
  }
  if (obj.if !== undefined) {
    const ifSchema = ctx.compileSame(obj.if);
    const thenSchema = obj.then !== undefined ? ctx.compileSame(obj.then) : undefined;
    const elseSchema = obj.else !== undefined ? ctx.compileSame(obj.else) : undefined;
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
