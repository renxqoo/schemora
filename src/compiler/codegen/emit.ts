import { selectedMethods, type CompileSchemaOptions } from "../../ir/compile-methods.ts";
import {
  compileExpression,
  patternKey,
  type StringPattern,
  type TemplatePart,
} from "../../ir/template.ts";
import { patternSource } from "../../ir/regex.ts";
import {
  isCustomWireBuiltin,
  isEncodableNode,
  isNodePureIdentity,
  walkNodes,
  visitChildren,
  depthLimit,
  canAcceptUndefined,
  canReturnSameRef,
  isSafePlainKey,
  hasPropertyDefault,
  fieldMessage,
  objectBranch,
} from "../../ir/walk.ts";
import { needsRuntimeDep } from "../../ir/deps.ts";
import { FORMAT_PATTERNS } from "../../ir/formats.ts";
import type {
  AnySchema,
  BuiltinCodecId,
  BuiltinTransformId,
  CodecNode,
  IRNode,
  LiteralValue,
  ObjectNode,
  UnionNode,
} from "../../ir/nodes.ts";
import { analyzeSchema, type AnalyzedSchema } from "../mid/analyze.ts";
import {
  synthesizeUnionDispatch,
  type ObjectDecisionPlan,
  type RootTypeTag,
} from "../mid/decision-tree.ts";
import { isNodeStringEscapeFree } from "../mid/escape-free.ts";
import {
  emitTypeDeclarations,
  objLiteralKey,
  propAccess,
  sanitizeIdent,
  serializeLiteral,
  serializePrimitiveDefault,
} from "./utils.ts";

function regexLiteral(source: string, flags: string): string {
  return `/${source}/${flags}`;
}
function emitTemplatePart(part: TemplatePart): string {
  if (typeof part === "string") return JSON.stringify(part);
  if ("base" in part) {
    const fields = Object.entries(part.constraints).map(
      ([k, v]) => `${JSON.stringify(k)}:${serializePrimitiveDefault(v)}`,
    );
    return `{base:${emitTemplatePart(part.base)},constraints:{${fields.join(",")}}}`;
  }
  if ("anyOf" in part) return `{anyOf:[${part.anyOf.map(emitTemplatePart).join(",")}]}`;
  if ("parts" in part) return `{parts:[${part.parts.map(emitTemplatePart).join(",")}]}`;
  if ("expression" in part) return compileExpression(part.expression, regexLiteral);
  if ("source" in part) return regexLiteral(part.source, part.flags);
  return JSON.stringify(part);
}

export interface EmitOptions extends Pick<CompileSchemaOptions, "methods"> {
  readonly name: string;
  readonly scopePrefix?: string;
  readonly runtimeImport?: string;
  readonly targetEngine?: "auto" | "bun" | "v8";
  readonly maxDepth?: number;
  readonly rejectReDoS?: boolean;
  readonly tsTypes?: boolean;
  readonly exportFns?: boolean;
  readonly outTypeExpr?: string;
  readonly inTypeExpr?: string;
}

export interface SchemaFragmentFnNames {
  readonly is?: string;
  readonly decode?: string;
  readonly parse?: string;
  readonly encode?: string;
  readonly stringify?: string;
  readonly validateStringify?: string;
  readonly bindDeps?: string;
}

export interface SchemaFragment {
  readonly body: string;
  readonly usedHelpers: ReadonlySet<string>;
  readonly needsFailSentinel: boolean;
  readonly bindFnName?: string;
  readonly fnNames: SchemaFragmentFnNames;
  readonly analyzed: AnalyzedSchema;
}

export interface EmittedArtifact {
  readonly code: string;
  readonly analyzed: AnalyzedSchema;
}

type HelperName =
  | "testPredicate"
  | "runFactory"
  | "checkedJson"
  | "requireJsonText"
  | "escStr"
  | "stringifyJsonWire"
  | "checkMultipleOf"
  | "claimRecordKey"
  | "checkRecordKeyCount"
  | "hasUniqueItems"
  | "setSafeProp"
  | "mergeIntersect"
  | "shareUnchanged"
  | "hasOwn"
  | "describeType"
  | "matchesMime"
  | "ValidationError"
  | "validateIsoCalendarDate"
  | "validateIsoDateTime"
  | "validateIsoTime"
  | "validateIpv6"
  | "validateEmailDomain"
  | "validateHttpUrl"
  | "matchTemplate"
  | "isStringBoolWire"
  | "decodeStringBool"
  | "isCoerceBoolWire"
  | "decodeCoerceBool"
  | "isCoerceNumberWire"
  | "decodeCoerceNumber"
  | "isCoerceIntWire"
  | "isCoerceBigIntWire"
  | "decodeCoerceBigInt"
  | "isCoerceDateWire"
  | "decodeCoerceDate"
  | "isCoerceStringWire";

function isFastScalar(node: IRNode, side: "wire" | "domain"): boolean {
  switch (node.kind) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "symbol":
    case "null":
    case "enum":
      return true;
    case "literal":
      return node.value !== undefined;
    case "readonly":
    case "nullable":
      return isFastScalar(node.inner, side);
    case "optional":
    case "default":
    case "catch":
      return side === "domain" && isFastScalar(node.inner, side);
    default:
      return false;
  }
}

function isExpensiveScalar(node: IRNode): boolean {
  while (
    node.kind === "readonly" ||
    node.kind === "nullable" ||
    node.kind === "optional" ||
    node.kind === "default" ||
    node.kind === "catch"
  ) {
    node = node.inner;
  }
  return node.kind === "string" && (node.pattern !== undefined || node.format !== undefined);
}

const ISSUE_TYPE = "_Issue";

class CodeBuilder {
  private varSeq = 0;
  private fnSeq = 0;
  private readonly signatures = new Map<string, string>();
  private readonly nodeKeyCache = new WeakMap<IRNode, string>();
  private readonly keyCounts = new Map<string, number>();
  private readonly isSubCache = new Map<string, string>();
  private readonly decSubCache = new Map<string, string>();
  private readonly coldSubCache = new Map<string, string>();
  private readonly encSubCache = new Map<string, string>();
  private readonly strSubCache = new Map<string, string>();
  private readonly isResidualCache = new Map<string, string>();
  private readonly decResidualCache = new Map<string, string>();
  private readonly coldResidualCache = new Map<string, string>();
  private readonly strResidualCache = new Map<string, string>();
  private readonly ownCheckCache = new Map<string, string>();
  private readonly tagSetCache = new Map<string, string>();
  private readonly mimeListCache = new Map<string, string>();
  readonly helperFns: string[] = [];
  readonly usedHelpers = new Set<string>();
  readonly usedFormats = new Set<string>();
  usesFailSentinel = false;
  readonly analyzed: AnalyzedSchema;
  readonly scope: string;
  readonly name: string;
  readonly targetEngine: "auto" | "bun" | "v8";
  readonly includeIs: boolean;
  readonly includeDecode: boolean;
  readonly includeParse: boolean;
  readonly includeEncode: boolean;
  readonly includeStringify: boolean;
  readonly includeValidateStringify: boolean;
  readonly maxDepth: number;
  readonly tsTypes: boolean;
  readonly outTypeExpr: string;
  readonly inTypeExpr: string;

  constructor(analyzed: AnalyzedSchema, opts: EmitOptions & { maxDepth: number }) {
    this.analyzed = analyzed;
    this.name = sanitizeIdent(opts.name);
    this.scope = opts.scopePrefix ?? `_${this.name}_`;
    this.targetEngine = opts.targetEngine ?? "auto";
    const methods = selectedMethods(opts);
    this.includeIs = methods.has("is");
    this.includeDecode = methods.has("decode");
    this.includeParse = methods.has("parse");
    this.includeEncode = methods.has("encode");
    this.includeStringify = methods.has("stringify");
    this.includeValidateStringify = methods.has("validateStringify");
    this.maxDepth = opts.maxDepth;
    this.tsTypes = opts.tsTypes ?? false;
    this.outTypeExpr = opts.outTypeExpr ?? "unknown";
    this.inTypeExpr = opts.inTypeExpr ?? "unknown";
    this.indexSubgraph(analyzed.root);
    for (const def of analyzed.lazyDefs.values()) {
      this.indexSubgraph(def);
    }
  }

  private depId(val: unknown): number {
    const idx = this.analyzed.depIndex.get(val);
    if (idx === undefined) throw new Error("Unregistered dependency");
    return idx;
  }

  private nodeKey(node: IRNode): string {
    const cached = this.nodeKeyCache.get(node);
    if (cached !== undefined) return cached;
    let key: string;
    switch (node.kind) {
      case "string":
        key = `S:${node.patternName ?? ""}:${node.min ?? ""}:${node.max ?? ""}:${node.format ?? ""}:${node.pattern ? patternKey(node.pattern) : ""}:${JSON.stringify(node.startsWith ?? null)}:${JSON.stringify(node.endsWith ?? null)}:${JSON.stringify(node.includes ?? null)}`;
        break;
      case "number":
        key = `N:${node.int ? 1 : 0}:${node.safeInt ? 1 : 0}:${node.finite ? 1 : 0}:${node.min ?? ""}:${node.max ?? ""}:${node.exclusiveMin ?? ""}:${node.exclusiveMax ?? ""}:${node.multipleOf ?? ""}`;
        break;
      case "boolean":
        key = "B";
        break;
      case "bigint":
        key = `BI:${node.min?.toString() ?? ""}:${node.max?.toString() ?? ""}`;
        break;
      case "date":
        key = `DT:${node.min ?? ""}:${node.max ?? ""}`;
        break;
      case "blob":
        key = `BL:${node.file ? 1 : 0}:${node.minSize ?? ""}:${node.maxSize ?? ""}:${node.mime ? JSON.stringify(node.mime) : ""}`;
        break;
      case "uint8array":
        key = `U8:${node.min ?? ""}:${node.max ?? ""}`;
        break;
      case "symbol":
        key = "SY";
        break;
      case "null":
        key = "NL";
        break;
      case "undefined":
        key = "UD";
        break;
      case "unknown":
        key = "UK";
        break;
      case "never":
        key = "NV";
        break;
      case "literal":
        key = `L:${typeof node.value}:${serializeLiteral(node.value)}`;
        break;
      case "enum":
        key = `E:[${node.values.map((v) => `${typeof v}:${serializeLiteral(v)}`).join(",")}]`;
        break;
      case "optional":
      case "nullable":
      case "undefinable":
      case "readonly":
        key = `${node.kind}(${this.nodeKey(node.inner)})`;
        break;
      case "default": {
        const dv = node.defaultValue;
        const dvKey = needsRuntimeDep(dv, node.isFactory)
          ? `dep:${this.depId(dv)}`
          : `val:${typeof dv}:${serializePrimitiveDefault(dv)}`;
        key = `DEF(${dvKey},${this.nodeKey(node.inner)})`;
        break;
      }
      case "catch": {
        const fv = node.fallbackValue;
        const fvKey = needsRuntimeDep(fv, node.isFactory)
          ? `dep:${this.depId(fv)}`
          : `val:${typeof fv}:${serializePrimitiveDefault(fv)}`;
        key = `CAT(${fvKey},${this.nodeKey(node.inner)})`;
        break;
      }
      case "object":
        key = `O:${node.extraKeys}:${node.minProps ?? ""}:${node.maxProps ?? ""}{${node.props.map((p) => `${JSON.stringify(p.key)}:${p.optional ? 1 : 0}:${this.nodeKey(p.schema)}`).join(",")}}`;
        break;
      case "array":
        key = `A:${node.min ?? ""}:${node.max ?? ""}:${node.unique ? 1 : 0}[${this.nodeKey(node.item)}]`;
        break;
      case "tuple":
        key = `T[${node.items.map((it) => this.nodeKey(it)).join(",")}|${node.rest ? this.nodeKey(node.rest) : ""}]`;
        break;
      case "record":
        key = `R:${node.plainObject ? 1 : 0}:${node.minProps ?? ""}:${node.maxProps ?? ""}<${this.nodeKey(node.key)},${this.nodeKey(node.value)}>`;
        break;
      case "map":
        key = `M:${node.min ?? ""}:${node.max ?? ""}<${this.nodeKey(node.key)},${this.nodeKey(node.value)}>`;
        break;
      case "set":
        key = `ST:${node.min ?? ""}:${node.max ?? ""}<${this.nodeKey(node.item)}>`;
        break;
      case "instanceof":
        key = `IO:${this.depId(node.ctor)}:${JSON.stringify(node.name)}`;
        break;
      case "union":
        key = `U:${JSON.stringify(node.discriminator)}(${node.options.map((o) => this.nodeKey(o)).join("|")})`;
        break;
      case "xor":
        key = `X(${node.options.map((o) => this.nodeKey(o)).join("^")})`;
        break;
      case "conditional":
        key = `IF(${this.nodeKey(node.condition)}?${node.thenBranch ? this.nodeKey(node.thenBranch) : ""}:${node.elseBranch ? this.nodeKey(node.elseBranch) : ""})`;
        break;
      case "intersection":
        key = `IX(${this.nodeKey(node.left)}&${this.nodeKey(node.right)})`;
        break;
      case "refine":
        key = `RF(${this.depId(node.check.fn)}:${JSON.stringify(node.check.id)}:${JSON.stringify(node.check.message ?? null)}:${JSON.stringify(node.check.path ?? null)},${this.nodeKey(node.inner)})`;
        break;
      case "codec":
        if (node.builtin !== undefined) {
          key = isCustomWireBuiltin(node.builtin)
            ? `CDBI(${node.builtin}->${this.nodeKey(node.domain)})`
            : `CDBI(${node.builtin},${this.nodeKey(node.wire)}->${this.nodeKey(node.domain)})`;
        } else {
          key = `CD(${JSON.stringify(node.name)}:${this.depId(node.decode)}:${this.depId(node.encode)}:${node.stringifyWireDirect ? this.depId(node.stringifyWireDirect) : ""},${this.nodeKey(node.wire)}->${this.nodeKey(node.domain)})`;
        }
        break;
      case "transform":
        key =
          node.builtin !== undefined
            ? `TRBI(${node.builtin},${this.nodeKey(node.inner)})`
            : `TR(${this.depId(node.fn)}:${JSON.stringify(node.name)},${this.nodeKey(node.inner)},${this.nodeKey(node.output)})`;
        break;
      case "lazy":
        key = `LZ:${JSON.stringify(node.id)}`;
        break;
      case "custom":
        key = `CS(${this.depId(node.predicate)}:${JSON.stringify(node.name)})`;
        break;
    }
    if (node.message !== undefined) {
      key += `@m:${JSON.stringify(node.message)}`;
    }
    // Intern signatures bottom-up. Embedding a child's complete signature
    // at every edge expands a shared graph exponentially.
    let id = this.signatures.get(key);
    if (id === undefined) {
      id = String(this.signatures.size);
      this.signatures.set(key, id);
    }
    this.nodeKeyCache.set(node, id);
    return id;
  }

  private indexSubgraph(node: IRNode): void {
    const k = this.nodeKey(node);
    const count = this.keyCounts.get(k) ?? 0;
    this.keyCounts.set(k, count + 1);
    // A repeated signature already has an outlined body. Lazy definitions
    // are separate roots, so never follow their back edges here.
    if (count || node.kind === "lazy") return;
    visitChildren(
      node,
      (child) => {
        this.indexSubgraph(child);
        return false;
      },
      "dependencies",
    );
  }

  private shouldOutline(node: IRNode, isTopOfFn: boolean): boolean {
    if (isTopOfFn) return false;
    switch (node.kind) {
      case "object": {
        if (node.props.length >= 6) return true;
        return (this.keyCounts.get(this.nodeKey(node)) ?? 0) > 1;
      }
      case "array":
      case "tuple":
      case "record":
      case "map":
      case "set":
      case "union":
      case "xor":
      case "conditional":
      case "intersection":
        return (this.keyCounts.get(this.nodeKey(node)) ?? 0) > 1;
      default:
        return false;
    }
  }

  sym(suffix: string): string {
    return `${this.scope}${suffix}`;
  }

  v(prefix = "_v"): string {
    return `${prefix}${this.varSeq++}`;
  }

  fnName(kind: string): string {
    return `${this.scope}${kind}_${this.fnSeq++}`;
  }

  reName(re: StringPattern): string {
    const key = patternKey(re);
    const idx = this.analyzed.regexpIndex.get(key);
    if (idx === undefined) throw new Error(`Unregistered regexp: ${key}`);
    return `${this.scope}re${idx}`;
  }

  fmtName(fmt: keyof typeof FORMAT_PATTERNS): string {
    this.usedFormats.add(fmt);
    return `${this.scope}fmt_${fmt.replace(/-/g, "_")}`;
  }

  depExpr(val: unknown): string {
    const idx = this.analyzed.depIndex.get(val);
    if (idx === undefined) throw new Error("Unregistered dependency");
    return this.tsTypes ? `${this.scope}deps[${idx}]!` : `${this.scope}deps[${idx}]`;
  }

  useHelper(name: HelperName): string {
    this.usedHelpers.add(name);
    return `_${name}`;
  }

  private emitObjCast(expr: string, out: string[], ind: string, prefix: string): string {
    if (!this.tsTypes) return expr;
    const objVar = this.v(prefix);
    out.push(`${ind}const ${objVar} = ${expr} as _Obj;`);
    return objVar;
  }

  private get hasLazy(): boolean {
    return this.analyzed.lazyDefs.size > 0;
  }

  private budgetArg(node: Extract<IRNode, { kind: "refine" }>, inDepthScope: boolean): string {
    return node.check.usesDepth ? `, ${this.maxDepth}${inDepthScope ? " - _depth" : ""}` : "";
  }

  private depthArg(inDepthScope: boolean): string {
    return inDepthScope ? ", _depth + 1" : ", 1";
  }

  private subDepthArg(target: IRNode, inDepthScope: boolean): string {
    if (target.kind === "lazy") return this.depthArg(inDepthScope);
    return this.hasLazy && inDepthScope ? ", _depth" : "";
  }

  // ==========================================================================
  // 1. Emit boolean guard `is(v)` (Domain type, zero allocation!)
  // ==========================================================================
  emitIsFn(fnId: string, node: IRNode, isLazyDef = false, isSubFn = false): string {
    const inDepth = isLazyDef || (isSubFn && this.hasLazy);
    const bodyLines: string[] = [];
    if (isLazyDef) {
      bodyLines.push(`  if (_depth > ${this.maxDepth}) return false;`);
    }
    this.emitIsCheck(node, "v", bodyLines, "  ", inDepth, true);
    const joined = bodyLines.join("\n");
    const vName = /\bv\b/.test(joined) ? "v" : "_v";
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? `${vName}: unknown` : vName}${depthParam}`;
    const ret = this.tsTypes ? ": boolean" : "";
    return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n");
  }

  private readonly lazyHelpers = new Set<string>();

  // Register before emitting the body. A recursive edge will see the same
  // declaration, including indirect calls from granular stringifiers.
  private lazyHelper(id: string, op: "is" | "dec" | "enc" | "cold" | "coldEnc" | "str"): string {
    const name = this.sym(`${op}_lazy_${this.analyzed.lazyFnIds.get(id)!}`);
    if (!this.lazyHelpers.has(name)) {
      this.lazyHelpers.add(name);
      const def = this.analyzed.lazyDefs.get(id)!;
      let body: string;
      switch (op) {
        case "is":
          body = this.emitIsFn(name, def, true);
          break;
        case "dec":
          body = this.emitDecFn(name, def, true);
          break;
        case "enc":
          body = this.emitEncFn(name, def, true);
          break;
        case "cold":
          body = this.emitColdFn(name, def, "decode", true);
          break;
        case "coldEnc":
          body = this.emitColdFn(name, def, "encode", true);
          break;
        case "str":
          body = this.emitStringifyFn(name, def, true);
          break;
      }
      this.helperFns.push(body);
    }
    return name;
  }

  private emitIsSubFn(node: IRNode): string {
    if (node.kind === "lazy") return this.lazyHelper(node.id, "is");
    const key = this.nodeKey(node);
    const cached = this.isSubCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName("is");
    this.isSubCache.set(key, id);
    this.helperFns.push(this.emitIsFn(id, node, false, true));
    return id;
  }

  private hasOwn(obj: string, key: string): string {
    const check = this.targetEngine === "v8" ? this.useHelper("hasOwn") : "Object.hasOwn";
    return `${check}(${obj}, ${key})`;
  }

  private emitOwnCheckFn(keys: readonly string[]): string {
    const sorted = [...new Set(keys)].sort();
    const cacheKey = JSON.stringify(sorted);
    const cached = this.ownCheckCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const id = this.fnName("own");
    this.ownCheckCache.set(cacheKey, id);
    const param = this.tsTypes ? "o: _Obj" : "o";
    const ret = this.tsTypes ? ": boolean" : "";
    const cond = sorted.map((k) => this.hasOwn("o", JSON.stringify(k))).join(" && ");
    this.helperFns.push(
      `function ${id}(${param})${ret} { return Object.getPrototypeOf(o) === null || (${cond}); }`,
    );
    return id;
  }

  private emitTagSet(values: readonly string[]): string {
    const sorted = [...new Set(values)].sort();
    const cacheKey = JSON.stringify(sorted);
    const cached = this.tagSetCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const id = this.fnName("tags");
    this.tagSetCache.set(cacheKey, id);
    const entries = sorted.map((v) => `${objLiteralKey(v)}: 1`).join(", ");
    const decl = this.tsTypes
      ? `const ${id}: Record<string, 1 | undefined> = Object.assign(Object.create(null) as Record<string, 1 | undefined>, { ${entries} });`
      : `const ${id} = Object.assign(Object.create(null), { ${entries} });`;
    this.helperFns.push(decl);
    return id;
  }

  private mimeListConst(mime: readonly string[]): string {
    const cacheKey = JSON.stringify(mime);
    const cached = this.mimeListCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const id = this.fnName("mime");
    this.mimeListCache.set(cacheKey, id);
    const decl = this.tsTypes
      ? `const ${id}: readonly string[] = ${cacheKey};`
      : `const ${id} = ${cacheKey};`;
    this.helperFns.push(decl);
    return id;
  }

  private emitObjectHeaderCheck(expr: string, failStmt: string): string {
    return `if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) ${failStmt}`;
  }

  private emitFormatCondition(fmt: keyof typeof FORMAT_PATTERNS, expr: string): string[] {
    const conds = [`!${this.fmtName(fmt)}.test(${expr})`];
    if (fmt === "iso-date") conds.push(`!${this.useHelper("validateIsoCalendarDate")}(${expr})`);
    else if (fmt === "iso-datetime")
      conds.push(`!${this.useHelper("validateIsoDateTime")}(${expr})`);
    else if (fmt === "iso-time") conds.push(`!${this.useHelper("validateIsoTime")}(${expr})`);
    else if (fmt === "ipv6") conds.push(`!${this.useHelper("validateIpv6")}(${expr})`);
    else if (fmt === "email") conds.push(`!${this.useHelper("validateEmailDomain")}(${expr})`);
    else if (fmt === "url") conds.push(`!${this.useHelper("validateHttpUrl")}(${expr})`);
    return conds;
  }

  private emitIsCheck(
    node: IRNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    isTopOfFn = false,
    failStmt = "return false;",
  ): void {
    if (this.shouldOutline(node, isTopOfFn)) {
      const fn = this.emitIsSubFn(node);
      out.push(`${ind}if (!${fn}(${expr}${this.subDepthArg(node, inLazy)})) ${failStmt}`);
      return;
    }
    switch (node.kind) {
      case "string": {
        const conds: string[] = [`typeof ${expr} !== "string"`];
        if (node.min !== undefined && node.max !== undefined && node.min === node.max) {
          conds.push(`${expr}.length !== ${node.min}`);
        } else {
          if (node.min !== undefined) conds.push(`${expr}.length < ${node.min}`);
          if (node.max !== undefined) conds.push(`${expr}.length > ${node.max}`);
        }
        if (node.startsWith !== undefined) {
          conds.push(`!${expr}.startsWith(${JSON.stringify(node.startsWith)})`);
        }
        if (node.endsWith !== undefined) {
          conds.push(`!${expr}.endsWith(${JSON.stringify(node.endsWith)})`);
        }
        if (node.includes !== undefined) {
          conds.push(`!${expr}.includes(${JSON.stringify(node.includes)})`);
        }
        if (node.format !== undefined) conds.push(...this.emitFormatCondition(node.format, expr));
        if (node.pattern !== undefined) conds.push(`!${this.reName(node.pattern)}.test(${expr})`);
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        return;
      }
      case "number": {
        const conds: string[] = [`typeof ${expr} !== "number"`];
        if (node.safeInt) conds.push(`!Number.isSafeInteger(${expr})`);
        else if (node.int) {
          conds.push(
            this.targetEngine === "v8" ? `${expr} % 1 !== 0` : `!Number.isInteger(${expr})`,
          );
        } else if (node.finite) conds.push(`!Number.isFinite(${expr})`);
        else conds.push(`Number.isNaN(${expr})`);
        if (node.min !== undefined) conds.push(`${expr} < ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr} > ${node.max}`);
        if (node.exclusiveMin !== undefined) conds.push(`${expr} <= ${node.exclusiveMin}`);
        if (node.exclusiveMax !== undefined) conds.push(`${expr} >= ${node.exclusiveMax}`);
        if (node.multipleOf !== undefined) {
          conds.push(`!${this.useHelper("checkMultipleOf")}(${expr}, ${node.multipleOf})`);
        }
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        return;
      }
      case "boolean":
        out.push(`${ind}if (typeof ${expr} !== "boolean") ${failStmt}`);
        return;
      case "bigint": {
        const conds: string[] = [`typeof ${expr} !== "bigint"`];
        if (node.min !== undefined) conds.push(`${expr} < ${node.min.toString()}n`);
        if (node.max !== undefined) conds.push(`${expr} > ${node.max.toString()}n`);
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        return;
      }
      case "date": {
        out.push(`${ind}if (!(${expr} instanceof Date)) ${failStmt}`);
        const msVar = this.v("_ms");
        out.push(`${ind}const ${msVar} = ${expr}.getTime();`);
        const conds = [`Number.isNaN(${msVar})`];
        if (node.min !== undefined) conds.push(`${msVar} < ${node.min}`);
        if (node.max !== undefined) conds.push(`${msVar} > ${node.max}`);
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        return;
      }
      case "blob": {
        const ctor = node.file ? "File" : "Blob";
        out.push(
          `${ind}if (typeof ${ctor} !== "function" || !(${expr} instanceof ${ctor})) ${failStmt}`,
        );
        const conds: string[] = [];
        if (node.minSize !== undefined) conds.push(`${expr}.size < ${node.minSize}`);
        if (node.maxSize !== undefined) conds.push(`${expr}.size > ${node.maxSize}`);
        if (conds.length > 0) out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        if (node.mime !== undefined) {
          const mm = this.useHelper("matchesMime");
          const mimeConst = this.mimeListConst(node.mime);
          out.push(`${ind}if (!${mm}(${expr}.type, ${mimeConst})) ${failStmt}`);
        }
        return;
      }
      case "uint8array": {
        out.push(`${ind}if (!(${expr} instanceof Uint8Array)) ${failStmt}`);
        const conds: string[] = [];
        if (node.min !== undefined) conds.push(`${expr}.byteLength < ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr}.byteLength > ${node.max}`);
        if (conds.length > 0) out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        return;
      }
      case "symbol":
        out.push(`${ind}if (typeof ${expr} !== "symbol") ${failStmt}`);
        return;
      case "null":
        out.push(`${ind}if (${expr} !== null) ${failStmt}`);
        return;
      case "undefined":
        out.push(`${ind}if (${expr} !== undefined) ${failStmt}`);
        return;
      case "unknown":
        return;
      case "never":
        out.push(`${ind}${failStmt}`);
        return;
      case "literal":
        out.push(`${ind}if (${expr} !== ${serializeLiteral(node.value)}) ${failStmt}`);
        return;
      case "enum": {
        const conds = node.values.map((val) => `${expr} !== ${serializeLiteral(val)}`);
        out.push(`${ind}if (${conds.join(" && ")}) ${failStmt}`);
        return;
      }
      case "optional":
      case "default":
      case "catch":
      case "readonly":
        this.emitIsCheck(node.inner, expr, out, ind, inLazy, false, failStmt);
        return;
      case "nullable":
        out.push(`${ind}if (${expr} !== null) {`);
        this.emitIsCheck(node.inner, expr, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
        return;
      case "undefinable":
        out.push(`${ind}if (${expr} !== undefined) {`);
        this.emitIsCheck(node.inner, expr, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
        return;
      case "object": {
        out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) ${failStmt}`);
        const objVar = this.emitObjCast(expr, out, ind, "_o");
        this.emitObjectBodyIs(node, objVar, out, ind, inLazy, failStmt, undefined, true);
        return;
      }
      case "array": {
        const conds = [`!Array.isArray(${expr})`];
        if (node.min !== undefined && node.max !== undefined && node.min === node.max) {
          conds.push(`${expr}.length !== ${node.min}`);
        } else {
          if (node.min !== undefined) conds.push(`${expr}.length < ${node.min}`);
          if (node.max !== undefined) conds.push(`${expr}.length > ${node.max}`);
        }
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        if (node.item.kind !== "unknown") {
          const iVar = this.v("_i");
          const lenVar = this.v("_len");
          const itVar = this.v("_it");
          out.push(
            `${ind}for (let ${iVar} = 0, ${lenVar} = ${expr}.length; ${iVar} < ${lenVar}; ${iVar}++) {`,
          );
          out.push(`${ind}  const ${itVar}${this.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
          this.emitIsCheck(node.item, itVar, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        }
        if (node.unique) {
          out.push(`${ind}if (!${this.useHelper("hasUniqueItems")}(${expr})) ${failStmt}`);
        }
        return;
      }
      case "tuple": {
        const lenCheck =
          node.rest === undefined
            ? `${expr}.length !== ${node.items.length}`
            : `${expr}.length < ${node.items.length}`;
        out.push(`${ind}if (!Array.isArray(${expr}) || ${lenCheck}) ${failStmt}`);
        for (let i = 0; i < node.items.length; i++) {
          const tv = this.v("_t");
          out.push(`${ind}const ${tv}${this.tsTypes ? ": unknown" : ""} = ${expr}[${i}];`);
          this.emitIsCheck(node.items[i]!, tv, out, ind, inLazy, false, failStmt);
        }
        if (node.rest !== undefined && node.rest.kind !== "unknown") {
          const iVar = this.v("_i");
          const lenVar = this.v("_len");
          const rv = this.v("_rt");
          out.push(
            `${ind}for (let ${iVar} = ${node.items.length}, ${lenVar} = ${expr}.length; ${iVar} < ${lenVar}; ${iVar}++) {`,
          );
          out.push(`${ind}  const ${rv}${this.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
          this.emitIsCheck(node.rest, rv, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        }
        return;
      }
      case "record": {
        out.push(
          `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) ${failStmt}`,
        );
        if (node.plainObject) {
          const pVar = this.v("_rp");
          out.push(
            `${ind}const ${pVar}${this.tsTypes ? ": unknown" : ""} = Object.getPrototypeOf(${expr});`,
          );
          out.push(`${ind}if (${pVar} !== Object.prototype && ${pVar} !== null) ${failStmt}`);
        }
        const objVar = this.emitObjCast(expr, out, ind, "_rec");
        const keysVar = this.v("_ks");
        const iVar = this.v("_i");
        const kVar = this.v("_k");
        const rv = this.v("_rv");
        out.push(`${ind}const ${keysVar} = Object.keys(${objVar});`);
        if (node.minProps !== undefined) {
          out.push(`${ind}if (${keysVar}.length < ${node.minProps}) ${failStmt}`);
        }
        if (node.maxProps !== undefined) {
          out.push(`${ind}if (${keysVar}.length > ${node.maxProps}) ${failStmt}`);
        }
        out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${keysVar}.length; ${iVar}++) {`);
        out.push(`${ind}  const ${kVar} = ${keysVar}[${iVar}]${this.tsTypes ? "!" : ""};`);
        this.emitIsCheck(node.key, kVar, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}  const ${rv} = ${objVar}[${kVar}];`);
        this.emitIsCheck(node.value, rv, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
        return;
      }
      case "map": {
        const conds = [`!(${expr} instanceof Map)`];
        if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        const kVar = this.v("_mk");
        const vVar = this.v("_mv");
        out.push(`${ind}for (const [${kVar}, ${vVar}] of ${expr}.entries()) {`);
        this.emitIsCheck(node.key, kVar, out, `${ind}  `, inLazy, false, failStmt);
        this.emitIsCheck(node.value, vVar, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
        return;
      }
      case "set": {
        const conds = [`!(${expr} instanceof Set)`];
        if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
        out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
        const itVar = this.v("_sv");
        out.push(`${ind}for (const ${itVar} of ${expr}.values()) {`);
        this.emitIsCheck(node.item, itVar, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
        return;
      }
      case "instanceof": {
        const ctor = this.tsTypes
          ? `(${this.depExpr(node.ctor)} as unknown as abstract new (...a: never[]) => unknown)`
          : this.depExpr(node.ctor);
        out.push(`${ind}if (!(${expr} instanceof ${ctor})) ${failStmt}`);
        return;
      }
      case "union": {
        this.emitUnionIs(node, expr, out, ind, inLazy, failStmt);
        return;
      }
      case "xor": {
        const mc = this.v("_xc");
        out.push(`${ind}let ${mc} = 0;`);
        for (const opt of node.options) {
          const fn = this.emitIsSubFn(opt);
          out.push(
            `${ind}if (${fn}(${expr}${this.subDepthArg(opt, inLazy)}) && ++${mc} > 1) ${failStmt}`,
          );
        }
        out.push(`${ind}if (${mc} !== 1) ${failStmt}`);
        return;
      }
      case "conditional": {
        const condFn = this.emitIsSubFn(node.condition);
        const condCall = `${condFn}(${expr}${this.subDepthArg(node.condition, inLazy)})`;
        if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
          out.push(`${ind}if (${condCall}) {`);
          this.emitIsCheck(node.thenBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}} else {`);
          this.emitIsCheck(node.elseBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        } else if (node.thenBranch !== undefined) {
          out.push(`${ind}if (${condCall}) {`);
          this.emitIsCheck(node.thenBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        } else if (node.elseBranch !== undefined) {
          out.push(`${ind}if (!${condCall}) {`);
          this.emitIsCheck(node.elseBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        }
        return;
      }
      case "intersection": {
        this.emitIsCheck(node.left, expr, out, ind, inLazy, false, failStmt);
        if (this.tsTypes) {
          const rx = this.v("_ir");
          out.push(`${ind}const ${rx}: unknown = ${expr};`);
          this.emitIsCheck(node.right, rx, out, ind, inLazy, false, failStmt);
        } else {
          this.emitIsCheck(node.right, expr, out, ind, inLazy, false, failStmt);
        }
        return;
      }
      case "refine": {
        this.emitIsCheck(node.inner, expr, out, ind, inLazy, false, failStmt);
        out.push(
          `${ind}try { if (!${this.depExpr(node.check.fn)}.call(undefined, ${expr}${this.budgetArg(node, inLazy)})) ${failStmt} } catch { ${failStmt} }`,
        );
        return;
      }
      case "codec": {
        this.emitIsCheck(node.domain, expr, out, ind, inLazy, false, failStmt);
        return;
      }
      case "transform":
        this.emitIsCheck(node.output, expr, out, ind, inLazy, false, failStmt);
        return;
      case "lazy": {
        const fn = this.lazyHelper(node.id, "is");
        out.push(`${ind}if (!${fn}(${expr}${this.depthArg(inLazy)})) ${failStmt}`);
        return;
      }
      case "custom": {
        out.push(
          `${ind}if (!${this.useHelper("testPredicate")}(${this.depExpr(node.predicate)}, ${expr})) ${failStmt}`,
        );
        return;
      }
    }
  }

  private residualObjectKey(node: ObjectNode, skipKey: string): string {
    const rest = node.props
      .map((p) =>
        p.key === skipKey
          ? "#"
          : `${JSON.stringify(p.key)}:${p.optional ? 1 : 0}:${this.nodeKey(p.schema)}`,
      )
      .join(",");
    return `${JSON.stringify(skipKey)}:${node.extraKeys}:${node.minProps ?? ""}:${node.maxProps ?? ""}{${rest}}${node.message !== undefined ? `@m:${JSON.stringify(node.message)}` : ""}`;
  }

  private emitObjectBodyIs(
    node: ObjectNode,
    objVar: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    failStmt: string,
    skipKey?: string,
    checkArray = false,
    extraOwnKeys?: readonly string[],
  ): void {
    const props = skipKey === undefined ? node.props : node.props.filter((p) => p.key !== skipKey);
    const hasSafeProps =
      props.some((p) => isSafePlainKey(p.key)) ||
      (extraOwnKeys !== undefined && extraOwnKeys.some((k) => isSafePlainKey(k)));

    if (!hasSafeProps) {
      if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) ${failStmt}`);
      for (const prop of props) {
        const isReqDomain = !prop.optional || hasPropertyDefault(prop.schema);
        const pv = this.v("_p");
        const keyJson = JSON.stringify(prop.key);
        const access = propAccess(objVar, prop.key);

        if (isReqDomain) {
          out.push(`${ind}if (!${this.hasOwn(objVar, keyJson)}) ${failStmt}`);
          out.push(`${ind}const ${pv} = ${access};`);
          this.emitIsCheck(prop.schema, pv, out, ind, inLazy, false, failStmt);
        } else {
          const hasExpr = this.hasOwn(objVar, keyJson);
          out.push(`${ind}if (${hasExpr}) {`);
          out.push(`${ind}  const ${pv} = ${access};`);
          this.emitIsCheck(prop.schema, pv, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        }
      }
    } else {
      type PropEntry = (typeof props)[number];
      const preReqCheap: PropEntry[] = [];
      const postProps: PropEntry[] = [];
      const ownReqKeys: string[] = [];
      if (extraOwnKeys !== undefined) {
        for (const k of extraOwnKeys) {
          if (isSafePlainKey(k)) ownReqKeys.push(k);
        }
      }
      let needsPlainVar = false;

      for (const prop of props) {
        const isReqDomain = !prop.optional || hasPropertyDefault(prop.schema);
        const safe = isSafePlainKey(prop.key);
        if (isReqDomain && safe && !canAcceptUndefined(prop.schema, "domain")) {
          ownReqKeys.push(prop.key);
          if (isFastScalar(prop.schema, "domain") && !isExpensiveScalar(prop.schema)) {
            preReqCheap.push(prop);
          } else {
            postProps.push(prop);
          }
        } else {
          if (safe) needsPlainVar = true;
          postProps.push(prop);
        }
      }

      const preReq = preReqCheap;
      // Pre-load one safe required prop before Object.getPrototypeOf so V8 emits CheckMaps first.
      let preloadedKey: string | undefined;
      let preloadedVar: string | undefined;
      if (preReq.length === 0) {
        const firstSafe = postProps.find(
          (p) => (!p.optional || hasPropertyDefault(p.schema)) && isSafePlainKey(p.key),
        );
        if (firstSafe !== undefined) {
          preloadedKey = firstSafe.key;
          preloadedVar = this.v("_p");
          out.push(`${ind}const ${preloadedVar} = ${propAccess(objVar, firstSafe.key)};`);
        }
      }

      for (const prop of preReq) {
        const pv = this.v("_p");
        out.push(`${ind}const ${pv} = ${propAccess(objVar, prop.key)};`);
        this.emitIsCheck(prop.schema, pv, out, ind, inLazy, false, failStmt);
      }

      let plVar = "";
      if (needsPlainVar) {
        plVar = this.v("_pl");
        out.push(`${ind}const ${plVar} = Object.getPrototypeOf(${objVar}) === Object.prototype;`);
        if (ownReqKeys.length > 0) {
          const ownFn = this.emitOwnCheckFn(ownReqKeys);
          out.push(`${ind}if (!${plVar} && !${ownFn}(${objVar})) ${failStmt}`);
        }
      } else if (ownReqKeys.length > 0) {
        const ownFn = this.emitOwnCheckFn(ownReqKeys);
        out.push(
          `${ind}if (Object.getPrototypeOf(${objVar}) !== Object.prototype && !${ownFn}(${objVar})) ${failStmt}`,
        );
      }

      if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) ${failStmt}`);

      for (const prop of postProps) {
        const isReqDomain = !prop.optional || hasPropertyDefault(prop.schema);
        const safe = isSafePlainKey(prop.key);
        const keyJson = JSON.stringify(prop.key);
        const access = propAccess(objVar, prop.key);
        const pv =
          prop.key === preloadedKey && preloadedVar !== undefined ? preloadedVar : this.v("_p");
        const loadLine =
          prop.key === preloadedKey && preloadedVar !== undefined
            ? null
            : `${ind}const ${pv} = ${access};`;

        if (isReqDomain) {
          if (safe && !canAcceptUndefined(prop.schema, "domain")) {
            if (loadLine !== null) out.push(loadLine);
            this.emitIsCheck(prop.schema, pv, out, ind, inLazy, false, failStmt);
          } else if (safe) {
            out.push(
              `${ind}if (!(${plVar} ? ${keyJson} in ${objVar} : ${this.hasOwn(objVar, keyJson)})) ${failStmt}`,
            );
            if (loadLine !== null) out.push(loadLine);
            this.emitIsCheck(prop.schema, pv, out, ind, inLazy, false, failStmt);
          } else {
            out.push(`${ind}if (!${this.hasOwn(objVar, keyJson)}) ${failStmt}`);
            if (loadLine !== null) out.push(loadLine);
            this.emitIsCheck(prop.schema, pv, out, ind, inLazy, false, failStmt);
          }
        } else if (safe && !canAcceptUndefined(prop.schema, "domain")) {
          const r1 = this.v("_r");
          out.push(`${ind}const ${r1} = ${plVar} ? ${access} : undefined;`);
          out.push(
            `${ind}if (${r1} !== undefined || (${plVar} ? ${keyJson} in ${objVar} : ${this.hasOwn(objVar, keyJson)})) {`,
          );
          out.push(`${ind}  const ${pv} = ${plVar} ? ${r1} : ${access};`);
          this.emitIsCheck(prop.schema, pv, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        } else {
          const hasExpr = safe
            ? `(${plVar} ? ${keyJson} in ${objVar} : ${this.hasOwn(objVar, keyJson)})`
            : this.hasOwn(objVar, keyJson);
          out.push(`${ind}if (${hasExpr}) {`);
          out.push(`${ind}  const ${pv} = ${access};`);
          this.emitIsCheck(prop.schema, pv, out, `${ind}  `, inLazy, false, failStmt);
          out.push(`${ind}}`);
        }
      }
    }

    if (node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined) {
      const kl = this.v("_kl");
      const keys = this.v("_keys");
      out.push(`${ind}const ${keys}=Object.keys(${objVar});`);
      if (node.minProps !== undefined || node.maxProps !== undefined)
        out.push(`${ind}const ${kl}=${keys}.length;`);
      if (node.extraKeys === "reject") this.rejectUnknown(node, keys, out, ind, failStmt);
      if (node.minProps !== undefined) out.push(`${ind}if (${kl} < ${node.minProps}) ${failStmt}`);
      if (node.maxProps !== undefined) out.push(`${ind}if (${kl} > ${node.maxProps}) ${failStmt}`);
    }
  }

  private rejectUnknown(node: ObjectNode, keys: string, out: string[], ind: string, fail: string) {
    const key = this.v("_key");
    const names = node.props.map((p) => p.key);
    if (names.length === 0) {
      out.push(`${ind}if(${keys}.length) ${fail}`);
      return;
    }
    let condition = names.map((k) => `${key}!==${JSON.stringify(k)}`).join("&&");
    if (names.length > 8) {
      const set = this.v("_set");
      out.push(`${ind}const ${set}=new Set(${JSON.stringify(names)});`);
      condition = `!${set}.has(${key})`;
    }
    out.push(`${ind}for(const ${key} of ${keys})if(${condition}) ${fail}`);
  }

  private emitResidualObjectIsSubFn(node: ObjectNode, skipKey: string): string {
    const key = this.residualObjectKey(node, skipKey);
    const cached = this.isResidualCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName("isr");
    this.isResidualCache.set(key, id);
    const inDepth = this.hasLazy;
    const bodyLines: string[] = [];
    this.emitObjectBodyIs(
      node,
      "v",
      bodyLines,
      "  ",
      inDepth,
      "return false;",
      skipKey,
      false,
      isSafePlainKey(skipKey) ? [skipKey] : undefined,
    );
    const joined = bodyLines.join("\n");
    const vName = /\bv\b/.test(joined) ? "v" : "_v";
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? `${vName}: _Obj` : vName}${depthParam}`;
    const ret = this.tsTypes ? ": boolean" : "";
    this.helperFns.push(
      [`function ${id}(${param})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n"),
    );
    return id;
  }

  private emitUnionIs(
    union: UnionNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    failStmt = "return false;",
  ): void {
    const { options } = union;
    const plan = synthesizeUnionDispatch(union, "domain");
    const branchCallCache = new Map<number, { readonly fn: string; readonly arg: string }>();
    const getBranchCall = (idx: number): { readonly fn: string; readonly arg: string } => {
      let cached = branchCallCache.get(idx);
      if (cached === undefined) {
        const opt = options[idx]!;
        cached = { fn: this.emitIsSubFn(opt), arg: this.subDepthArg(opt, inLazy) };
        branchCallCache.set(idx, cached);
      }
      return cached;
    };

    if (plan.catchAllIndices.length > 0) {
      const checks = options.map((_, idx) => {
        const b = getBranchCall(idx);
        return `${b.fn}(${expr}${b.arg})`;
      });
      out.push(`${ind}if (!(${checks.join(" || ")})) ${failStmt}`);
      return;
    }

    if (plan.byType.size === 1 && plan.byType.has("object") && plan.objectPlan !== undefined) {
      // Fast path for uniform single-shape discriminated object unions: inline tag set + residual!
      if (
        plan.objectPlan.kind === "discriminated" &&
        isSafePlainKey(plan.objectPlan.key) &&
        this.tryEmitUniformDiscriminatedIs(
          plan.objectPlan,
          options,
          expr,
          out,
          ind,
          inLazy,
          failStmt,
        )
      ) {
        return;
      }
      out.push(
        `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) ${failStmt}`,
      );
      const objVar = this.emitObjCast(expr, out, ind, "_uo");
      if (plan.objectPlan.kind === "linear") {
        const checks = plan.objectPlan.branchIndices.map((idx) => {
          const b = getBranchCall(idx);
          return `${b.fn}(${objVar}${b.arg})`;
        });
        out.push(`${ind}if (!(${checks.join(" || ")})) ${failStmt}`);
        return;
      }
      const matched = this.v("_ok");
      out.push(`${ind}let ${matched}${this.tsTypes ? ": boolean" : ""} = false;`);
      this.emitObjectDecisionIs(
        plan.objectPlan,
        options,
        objVar,
        getBranchCall,
        matched,
        out,
        ind,
        inLazy,
      );
      out.push(`${ind}if (!${matched}) ${failStmt}`);
      return;
    }

    const okVar = this.v("_uok");
    out.push(`${ind}let ${okVar} = false;`);
    const nullGroup = plan.byType.get("null");
    const arrGroup = plan.byType.get("array");
    const primTags: readonly RootTypeTag[] = ["string", "number", "boolean", "bigint", "undefined"];
    const activePrimTags = primTags.filter((t) => (plan.byType.get(t)?.length ?? 0) > 0);
    const objIndices = plan.byType.get("object");
    const hasSwitch =
      activePrimTags.length > 0 || (objIndices !== undefined && objIndices.length > 0);

    let openedIf = false;
    if (nullGroup !== undefined && nullGroup.length > 0) {
      out.push(`${ind}if (${expr} === null) {`);
      this.emitBranchGroupIs(nullGroup, expr, getBranchCall, okVar, out, `${ind}  `);
      openedIf = true;
    } else if (hasSwitch || (arrGroup !== undefined && arrGroup.length > 0)) {
      out.push(`${ind}if (${expr} === null) { ${failStmt}`);
      openedIf = true;
    }
    if (arrGroup !== undefined && arrGroup.length > 0) {
      out.push(`${ind}${openedIf ? "} else " : ""}if (Array.isArray(${expr})) {`);
      this.emitBranchGroupIs(arrGroup, expr, getBranchCall, okVar, out, `${ind}  `);
      openedIf = true;
    } else if (objIndices !== undefined && objIndices.length > 0) {
      out.push(`${ind}${openedIf ? "} else " : ""}if (Array.isArray(${expr})) { ${failStmt}`);
      openedIf = true;
    }
    if (hasSwitch) {
      const subInd = openedIf ? `${ind}  ` : ind;
      if (openedIf) out.push(`${ind}} else {`);
      out.push(`${subInd}switch (typeof ${expr}) {`);
      for (const tag of activePrimTags) {
        out.push(`${subInd}  case "${tag}":`);
        this.emitBranchGroupIs(
          plan.byType.get(tag),
          expr,
          getBranchCall,
          okVar,
          out,
          `${subInd}    `,
        );
        out.push(`${subInd}    break;`);
      }
      if (objIndices !== undefined && objIndices.length > 0) {
        out.push(`${subInd}  case "object": {`);
        const objVar = this.emitObjCast(expr, out, `${subInd}    `, "_uo");
        if (plan.objectPlan !== undefined) {
          this.emitObjectDecisionIs(
            plan.objectPlan,
            options,
            objVar,
            getBranchCall,
            okVar,
            out,
            `${subInd}    `,
            inLazy,
          );
        } else {
          this.emitBranchGroupIs(objIndices, expr, getBranchCall, okVar, out, `${subInd}    `);
        }
        out.push(`${subInd}    break;`);
        out.push(`${subInd}  }`);
      }
      out.push(`${subInd}}`);
    }
    if (openedIf) out.push(`${ind}}`);
    out.push(`${ind}if (!${okVar}) ${failStmt}`);
  }

  private emitBranchGroupIs(
    indices: readonly number[] | undefined,
    expr: string,
    getBranchCall: (idx: number) => { readonly fn: string; readonly arg: string },
    okVar: string,
    out: string[],
    ind: string,
  ): void {
    if (indices === undefined || indices.length === 0) return;
    const checks = indices.map((idx) => {
      const b = getBranchCall(idx);
      return `${b.fn}(${expr}${b.arg})`;
    });
    out.push(`${ind}${okVar} = ${checks.join(" || ")};`);
  }

  private tryEmitUniformDiscriminatedIs(
    plan: Extract<ObjectDecisionPlan, { kind: "discriminated" }>,
    options: readonly IRNode[],
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    failStmt: string,
  ): boolean {
    if (plan.cases.length === 0) return false;
    let firstNode: ObjectNode | undefined;
    let firstKey: string | undefined;
    const allStrings = plan.cases.every((c) => typeof c.value === "string");
    for (const c of plan.cases) {
      const objNode = objectBranch(options[c.branchIndex]!);
      if (objNode === undefined) return false;
      const rk = this.residualObjectKey(objNode, plan.key);
      if (firstKey === undefined) {
        firstKey = rk;
        firstNode = objNode;
      } else if (rk !== firstKey) {
        return false;
      }
    }
    if (firstNode === undefined) return false;
    out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) ${failStmt}`);
    const objVar = this.emitObjCast(expr, out, ind, "_uo");
    const dk = this.v("_dk");
    out.push(`${ind}const ${dk} = ${propAccess(objVar, plan.key)};`);
    if (this.targetEngine === "v8" && allStrings && plan.cases.length > 4) {
      const tbl = this.emitTagSet(plan.cases.map((c) => String(c.value)));
      out.push(`${ind}if (typeof ${dk} !== "string" || ${tbl}[${dk}] !== 1) ${failStmt}`);
    } else if (plan.cases.length > 4) {
      out.push(`${ind}switch (${dk}) {`);
      for (const c of plan.cases) out.push(`${ind}  case ${serializeLiteral(c.value)}:`);
      out.push(`${ind}    break;`);
      out.push(`${ind}  default: ${failStmt}`);
      out.push(`${ind}}`);
    } else {
      const cond = plan.cases.map((c) => `${dk} !== ${serializeLiteral(c.value)}`).join(" && ");
      out.push(`${ind}if (${cond}) ${failStmt}`);
    }
    this.emitObjectBodyIs(firstNode, objVar, out, ind, inLazy, failStmt, plan.key, true, [
      plan.key,
    ]);
    return true;
  }

  private emitObjectDecisionIs(
    plan: ObjectDecisionPlan,
    options: readonly IRNode[],
    objVar: string,
    getBranchCall: (idx: number) => { readonly fn: string; readonly arg: string },
    okVar: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ): void {
    switch (plan.kind) {
      case "discriminated": {
        const keyExpr = propAccess(objVar, plan.key);
        const keyJson = JSON.stringify(plan.key);
        const dArg = this.hasLazy && inLazy ? ", _depth" : "";

        // Resolve each case to a deduplicated residual object check (header + discriminant already known!)
        const resolvedCases: {
          readonly value: LiteralValue;
          readonly fn: string | null;
          readonly arg: string;
        }[] = [];
        let canUseResidual = true;
        for (const c of plan.cases) {
          const objNode = objectBranch(options[c.branchIndex]!);
          if (objNode === undefined) {
            canUseResidual = false;
            break;
          }
          const isTrivial =
            objNode.props.length === 1 &&
            objNode.extraKeys !== "reject" &&
            objNode.minProps === undefined &&
            objNode.maxProps === undefined;
          resolvedCases.push({
            value: c.value,
            fn: isTrivial ? null : this.emitResidualObjectIsSubFn(objNode, plan.key),
            arg: dArg,
          });
        }

        const innerInd = `${ind}  `;
        if (canUseResidual) {
          const safeKey = isSafePlainKey(plan.key);
          const allStrings = resolvedCases.every((c) => typeof c.value === "string");
          const allNonTrivial = resolvedCases.every((c) => c.fn !== null);
          if (
            this.targetEngine === "v8" &&
            allStrings &&
            allNonTrivial &&
            resolvedCases.length > 8
          ) {
            const tblName = this.fnName("dt");
            const entries = resolvedCases.map(
              (c) => `  ${objLiteralKey(String(c.value))}: ${c.fn!}`,
            );
            const fnSig = this.hasLazy
              ? "(v: _Obj, _depth?: number) => boolean"
              : "(v: _Obj) => boolean";
            const tblDecl = this.tsTypes
              ? `const ${tblName}: Record<string, ${fnSig}> = Object.assign(Object.create(null) as Record<string, ${fnSig}>, {\n${entries.join(",\n")}\n});`
              : `const ${tblName} = Object.assign(Object.create(null), {\n${entries.join(",\n")}\n});`;
            this.helperFns.push(tblDecl);
            const dk = this.v("_dk");
            const df = this.v("_df");
            if (!safeKey) out.push(`${ind}if (${this.hasOwn(objVar, keyJson)}) {`);
            const bInd = safeKey ? ind : innerInd;
            out.push(`${bInd}const ${dk} = ${keyExpr};`);
            out.push(`${bInd}if (typeof ${dk} === "string") {`);
            out.push(`${bInd}  const ${df} = ${tblName}[${dk}];`);
            out.push(`${bInd}  if (${df} !== undefined) ${okVar} = ${df}(${objVar}${dArg});`);
            out.push(`${bInd}}`);
            if (!safeKey) out.push(`${ind}}`);
            return;
          }

          if (!safeKey || !allNonTrivial) out.push(`${ind}if (${this.hasOwn(objVar, keyJson)}) {`);
          const bInd = safeKey && allNonTrivial ? ind : innerInd;

          // Group fallthrough cases with identical residual fn for minimal code size!
          const groups = new Map<string, LiteralValue[]>();
          for (const c of resolvedCases) {
            const target = c.fn === null ? "__TRUE__" : `${c.fn}(${objVar}${c.arg})`;
            const list = groups.get(target) ?? [];
            list.push(c.value);
            groups.set(target, list);
          }
          out.push(`${bInd}switch (${keyExpr}) {`);
          for (const [target, vals] of groups) {
            for (const val of vals) {
              out.push(`${bInd}  case ${serializeLiteral(val)}:`);
            }
            out.push(`${bInd}    ${okVar} = ${target === "__TRUE__" ? "true" : target};`);
            out.push(`${bInd}    break;`);
          }
          out.push(`${bInd}}`);
          if (!safeKey || !allNonTrivial) out.push(`${ind}}`);
          return;
        }

        // Fallback for non-plain-object branches (e.g. lazy): original branch calls
        out.push(`${ind}switch (${keyExpr}) {`);
        for (const c of plan.cases) {
          const b = getBranchCall(c.branchIndex);
          out.push(`${ind}  case ${serializeLiteral(c.value)}:`);
          out.push(`${ind}    ${okVar} = ${b.fn}(${objVar}${b.arg});`);
          out.push(`${ind}    break;`);
        }
        out.push(`${ind}}`);
        return;
      }
      case "key-type": {
        const kv = this.v("_kt");
        out.push(`${ind}const ${kv} = ${propAccess(objVar, plan.key)};`);
        const nullBucket = plan.buckets.find((b) => b.tag === "null");
        const arrBucket = plan.buckets.find((b) => b.tag === "array");
        const otherBuckets = plan.buckets.filter((b) => b.tag !== "null" && b.tag !== "array");
        let opened = false;
        if (nullBucket !== undefined) {
          out.push(`${ind}if (${kv} === null) {`);
          this.emitObjectDecisionIs(
            nullBucket.plan,
            options,
            objVar,
            getBranchCall,
            okVar,
            out,
            `${ind}  `,
            inLazy,
          );
          opened = true;
        }
        if (arrBucket !== undefined) {
          out.push(`${ind}${opened ? "} else " : ""}if (Array.isArray(${kv})) {`);
          this.emitObjectDecisionIs(
            arrBucket.plan,
            options,
            objVar,
            getBranchCall,
            okVar,
            out,
            `${ind}  `,
            inLazy,
          );
          opened = true;
        }
        if (otherBuckets.length > 0) {
          const subInd = opened ? `${ind}  ` : ind;
          if (opened) out.push(`${ind}} else {`);
          else if (otherBuckets.some((b) => b.tag === "object")) {
            out.push(`${ind}if (${kv} !== null && !Array.isArray(${kv})) {`);
            opened = true;
          }
          const swInd = opened ? `${ind}  ` : subInd;
          out.push(`${swInd}switch (typeof ${kv}) {`);
          for (const b of otherBuckets) {
            out.push(`${swInd}  case "${b.tag}": {`);
            this.emitObjectDecisionIs(
              b.plan,
              options,
              objVar,
              getBranchCall,
              okVar,
              out,
              `${swInd}    `,
              inLazy,
            );
            out.push(`${swInd}    break;`);
            out.push(`${swInd}  }`);
          }
          out.push(`${swInd}}`);
        }
        if (opened) out.push(`${ind}}`);
        return;
      }
      case "linear":
        this.emitBranchGroupIs(plan.branchIndices, objVar, getBranchCall, okVar, out, ind);
        return;
    }
  }

  // ==========================================================================
  // 2. Emit zero-wrapper internal decoder `_dec(v)` -> value | _FAIL
  // ==========================================================================
  emitDecFn(fnId: string, node: IRNode, isLazyDef = false, isSubFn = false): string {
    this.usesFailSentinel = true;
    const inDepth = isLazyDef || (isSubFn && this.hasLazy);
    const bodyLines: string[] = [];
    if (isLazyDef) {
      bodyLines.push(`  if (_depth > ${this.maxDepth}) return _FAIL;`);
    }
    const outExpr = this.emitDecodeNode(node, "v", bodyLines, "  ", inDepth, true);
    bodyLines.push(`  return ${outExpr};`);
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? "v: unknown" : "v"}${depthParam}`;
    const ret = this.tsTypes ? ": unknown" : "";
    return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "}"].join("\n");
  }

  private emitDecSubFn(node: IRNode): string {
    if (node.kind === "lazy") return this.lazyHelper(node.id, "dec");
    const key = this.nodeKey(node);
    const cached = this.decSubCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName("dec");
    this.decSubCache.set(key, id);
    this.helperFns.push(this.emitDecFn(id, node, false, true));
    return id;
  }

  private emitFallback(
    value: unknown,
    isFactory: boolean,
    result: string,
    out: string[],
    ind: string,
  ): void {
    if (!isFactory) {
      const expr = needsRuntimeDep(value, false)
        ? this.depExpr(value)
        : serializePrimitiveDefault(value);
      out.push(`${ind}${result} = ${expr};`);
      return;
    }
    const fallback = this.v("_fb");
    out.push(`${ind}const ${fallback} = ${this.useHelper("runFactory")}(${this.depExpr(value)});`);
    out.push(`${ind}if (!${fallback}.ok) return _FAIL;`);
    out.push(`${ind}${result} = ${fallback}.value;`);
  }

  private emitBuiltinCodecWireCheck(builtin: BuiltinCodecId, expr: string): string | null {
    switch (builtin) {
      case "stringBool":
        return `${this.useHelper("isStringBoolWire")}(${expr})`;
      case "coerceInt":
        return `${this.useHelper("isCoerceIntWire")}(${expr})`;
      case "coerceNumber":
        return `${this.useHelper("isCoerceNumberWire")}(${expr})`;
      case "coerceBigInt":
        return `${this.useHelper("isCoerceBigIntWire")}(${expr})`;
      case "coerceBoolean":
        return `${this.useHelper("isCoerceBoolWire")}(${expr})`;
      case "coerceDate":
        return `${this.useHelper("isCoerceDateWire")}(${expr})`;
      case "coerceString":
        return `${this.useHelper("isCoerceStringWire")}(${expr})`;
      default:
        return null;
    }
  }

  private emitBuiltinCodecDecodeExpr(
    builtin: BuiltinCodecId,
    wireExpr: string,
    wireIsUnknown = false,
  ): string {
    const strCast = wireIsUnknown && this.tsTypes ? `${wireExpr} as string` : wireExpr;
    switch (builtin) {
      case "isoDateTime":
        return `new Date(${strCast})`;
      case "isoDate":
        return `new Date((${strCast}) + "T00:00:00.000Z")`;
      case "numberString":
      case "intString":
        return `Number(${wireExpr})`;
      case "bigintString":
        return `BigInt(${strCast})`;
      case "stringBool":
        return `${this.useHelper("decodeStringBool")}(${wireExpr})`;
      case "coerceInt":
      case "coerceNumber":
        return `${this.useHelper("decodeCoerceNumber")}(${wireExpr})`;
      case "coerceBigInt":
        return `${this.useHelper("decodeCoerceBigInt")}(${wireExpr})`;
      case "coerceBoolean":
        return `${this.useHelper("decodeCoerceBool")}(${wireExpr})`;
      case "coerceDate":
        return `${this.useHelper("decodeCoerceDate")}(${wireExpr})`;
      case "coerceString":
        return `String(${wireExpr})`;
      case "jsonString":
        return `JSON.parse(${strCast})`;
    }
  }

  private emitBuiltinEncode(
    builtin: BuiltinCodecId,
    domain: string,
    result: string,
    out: string[],
    ind: string,
    cold: boolean,
  ): void {
    const expr = this.emitBuiltinCodecEncodeExpr(builtin, domain, cold);
    const type = this.tsTypes ? ": unknown" : "";
    if (builtin !== "jsonString") {
      out.push(`${ind}const ${result}${type} = ${expr};`);
      return;
    }
    const failure = cold
      ? 'issues.push({ path:[...path], code:"custom", message:e instanceof Error ? e.message : "codec jsonString encode failed" }); return false;'
      : "return _FAIL;";
    out.push(`${ind}let ${result}${type};`);
    out.push(`${ind}try { ${result} = ${expr}; } catch${cold ? " (e)" : ""} { ${failure} }`);
  }

  private emitBuiltinCodecEncodeExpr(
    builtin: BuiltinCodecId,
    domExpr: string,
    domIsUnknown = false,
  ): string {
    const asDate = domIsUnknown && this.tsTypes ? `(${domExpr} as Date)` : domExpr;
    const asBig = domIsUnknown && this.tsTypes ? `(${domExpr} as bigint)` : domExpr;
    switch (builtin) {
      case "isoDateTime":
      case "coerceDate":
        return `${asDate}.toISOString()`;
      case "isoDate":
        return `${asDate}.toISOString().slice(0, 10)`;
      case "numberString":
      case "intString":
        return `"" + (${domIsUnknown && this.tsTypes ? `${domExpr} as number` : domExpr})`;
      case "bigintString":
      case "coerceBigInt":
        return `${asBig}.toString()`;
      case "stringBool":
        return `(${domExpr} ? "true" : "false")`;
      case "jsonString":
        return `JSON.stringify(${domExpr})`;
      case "coerceInt":
      case "coerceNumber":
      case "coerceBoolean":
      case "coerceString":
        return domExpr;
    }
  }

  private emitBuiltinTransformExpr(
    builtin: BuiltinTransformId,
    inExpr: string,
    inIsUnknown = false,
  ): string {
    const sExpr = inIsUnknown && this.tsTypes ? `(${inExpr} as string)` : inExpr;
    if (builtin === "trim") return `${sExpr}.trim()`;
    if (builtin === "toLowerCase") return `${sExpr}.toLowerCase()`;
    return `${sExpr}.toUpperCase()`;
  }

  private emitDomainEncoding(
    domain: IRNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ): string {
    if (isNodePureIdentity(domain, this.analyzed.lazyDefs, "encode")) return expr;
    const fn = this.emitEncSubFn(domain);
    const value = this.v("_cdv");
    out.push(`${ind}const ${value} = ${fn}(${expr}${this.subDepthArg(domain, inLazy)});`);
    out.push(`${ind}if (${value} === _FAIL) throw new TypeError("Invalid codec domain encoding");`);
    return value;
  }

  private emitBuiltinCodecStringifyExpr(
    node: CodecNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ): string {
    switch (node.builtin!) {
      case "isoDateTime":
      case "coerceDate":
        return `'"' + (${this.tsTypes ? `${expr} as Date` : expr}).toISOString() + '"'`;
      case "isoDate":
        return `'"' + (${this.tsTypes ? `${expr} as Date` : expr}).toISOString().slice(0, 10) + '"'`;
      case "numberString":
      case "intString":
        return `'"' + (${this.tsTypes ? `${expr} as number` : expr}) + '"'`;
      case "bigintString":
      case "coerceBigInt":
        return `'"' + (${this.tsTypes ? `${expr} as bigint` : expr}).toString() + '"'`;
      case "stringBool":
        return `(${expr} ? '"true"' : '"false"')`;
      case "coerceInt":
      case "coerceNumber":
        return `("" + ${this.tsTypes ? `(${expr} as number)` : expr})`;
      case "coerceBoolean":
        return `(${expr} ? "true" : "false")`;
      case "coerceString":
        return this.emitStringifyExpr(node.domain, expr, out, ind, inLazy);
      case "jsonString": {
        const domVal = this.emitDomainEncoding(node.domain, expr, out, ind, inLazy);
        return `${this.useHelper("stringifyJsonWire")}(${domVal})`;
      }
    }
  }

  private emitDecodeNode(
    node: IRNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    isTopOfFn = false,
  ): string {
    if (this.shouldOutline(node, isTopOfFn)) {
      const fn = this.emitDecSubFn(node);
      const dv = this.v("_sd");
      out.push(`${ind}const ${dv} = ${fn}(${expr}${this.subDepthArg(node, inLazy)});`);
      out.push(`${ind}if (${dv} === _FAIL) return _FAIL;`);
      return dv;
    }
    if (
      node.kind !== "object" &&
      node.kind !== "array" &&
      node.kind !== "tuple" &&
      node.kind !== "record" &&
      node.kind !== "map" &&
      node.kind !== "set" &&
      node.kind !== "union" &&
      node.kind !== "xor" &&
      node.kind !== "conditional" &&
      node.kind !== "intersection" &&
      node.kind !== "codec" &&
      node.kind !== "transform" &&
      node.kind !== "default" &&
      node.kind !== "catch" &&
      node.kind !== "lazy" &&
      isNodePureIdentity(node, this.analyzed.lazyDefs, "decode")
    ) {
      this.emitIsCheck(node, expr, out, ind, inLazy, false, "return _FAIL;");
      return expr;
    }

    switch (node.kind) {
      case "optional":
      case "readonly":
        return this.emitDecodeNode(node.inner, expr, out, ind, inLazy);
      case "nullable": {
        const res = this.v("_nl");
        out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = null;`);
        out.push(`${ind}if (${expr} !== null) {`);
        const innerRes = this.emitDecodeNode(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${innerRes};`);
        out.push(`${ind}}`);
        return res;
      }
      case "undefinable": {
        const res = this.v("_ud");
        out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = undefined;`);
        out.push(`${ind}if (${expr} !== undefined) {`);
        const innerRes = this.emitDecodeNode(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${innerRes};`);
        out.push(`${ind}}`);
        return res;
      }
      case "default": {
        const res = this.v("_df");
        out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""};`);
        out.push(`${ind}if (${expr} === undefined) {`);
        this.emitFallback(node.defaultValue, node.isFactory, res, out, ind + "  ");
        out.push(`${ind}} else {`);
        const innerRes = this.emitDecodeNode(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${innerRes};`);
        out.push(`${ind}}`);
        return res;
      }
      case "catch": {
        const subFn = this.emitDecSubFn(node.inner);
        const res = this.v("_ct");
        out.push(
          `${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = ${subFn}(${expr}${this.subDepthArg(node.inner, inLazy)});`,
        );
        out.push(`${ind}if (${res} === _FAIL) {`);
        this.emitFallback(node.fallbackValue, node.isFactory, res, out, ind + "  ");
        out.push(`${ind}}`);
        return res;
      }
      case "object":
        out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) return _FAIL;`);
        return this.emitObjectBody(
          node,
          this.emitObjCast(expr, out, ind, "_o"),
          out,
          ind,
          inLazy,
          "decode",
          undefined,
          true,
        );
      case "array":
      case "tuple":
      case "map":
      case "record":
      case "set":
        return this.emitCollection(node, expr, out, ind, inLazy, "decode");
      case "union":
        return this.emitUnionDecode(node, expr, out, ind, inLazy);
      case "xor": {
        const mc = this.v("_xc");
        const win = this.v("_xw");
        out.push(`${ind}let ${mc} = 0;`);
        out.push(`${ind}let ${win}${this.tsTypes ? ": unknown" : ""} = _FAIL;`);
        for (const opt of node.options) {
          const fn = this.emitDecSubFn(opt);
          const br = this.v("_xb");
          out.push(`${ind}const ${br} = ${fn}(${expr}${this.subDepthArg(opt, inLazy)});`);
          out.push(`${ind}if (${br} !== _FAIL) { if (++${mc} > 1) return _FAIL; ${win} = ${br}; }`);
        }
        out.push(`${ind}if (${mc} !== 1) return _FAIL;`);
        return win;
      }
      case "conditional": {
        const condFn = this.emitDecSubFn(node.condition);
        const condCall = `${condFn}(${expr}${this.subDepthArg(node.condition, inLazy)}) !== _FAIL`;
        const res = this.v("_cf");
        if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
          out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}if (${condCall}) {`);
          const tr = this.emitDecodeNode(node.thenBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${tr};`);
          out.push(`${ind}} else {`);
          const er = this.emitDecodeNode(node.elseBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${er};`);
          out.push(`${ind}}`);
        } else if (node.thenBranch !== undefined) {
          out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = ${expr};`);
          out.push(`${ind}if (${condCall}) {`);
          const tr = this.emitDecodeNode(node.thenBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${tr};`);
          out.push(`${ind}}`);
        } else if (node.elseBranch !== undefined) {
          out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = ${expr};`);
          out.push(`${ind}if (!(${condCall})) {`);
          const er = this.emitDecodeNode(node.elseBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${er};`);
          out.push(`${ind}}`);
        } else {
          out.push(`${ind}const ${res}${this.tsTypes ? ": unknown" : ""} = ${expr};`);
        }
        return res;
      }
      case "intersection": {
        const dl = this.emitDecodeNode(node.left, expr, out, ind, inLazy);
        let rExpr = expr;
        if (this.tsTypes) {
          rExpr = this.v("_ir");
          out.push(`${ind}const ${rExpr}: unknown = ${expr};`);
        }
        const dr = this.emitDecodeNode(node.right, rExpr, out, ind, inLazy);
        const mVar = this.v("_ix");
        out.push(`${ind}const ${mVar} = ${this.useHelper("mergeIntersect")}(${dl}, ${dr});`);
        out.push(`${ind}if (!${mVar}.ok) return _FAIL;`);
        return `${mVar}.value`;
      }
      case "refine": {
        const innerRes = this.emitDecodeNode(node.inner, expr, out, ind, inLazy);
        out.push(
          `${ind}try { if (!${this.depExpr(node.check.fn)}.call(undefined, ${innerRes}${this.budgetArg(node, inLazy)})) return _FAIL; } catch { return _FAIL; }`,
        );
        return innerRes;
      }
      case "codec": {
        if (node.builtin === "jsonString") {
          out.push(`${ind}if (typeof ${expr} !== "string") return _FAIL;`);
          const decVar = this.v("_cd");
          out.push(`${ind}let ${decVar}${this.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}try { ${decVar} = JSON.parse(${expr}); } catch { return _FAIL; }`);
          return this.emitDecodeNode(node.domain, decVar, out, ind, inLazy);
        }
        if (node.builtin !== undefined) {
          const wirePred = this.emitBuiltinCodecWireCheck(node.builtin, expr);
          let wireRes: string;
          if (wirePred !== null) {
            out.push(`${ind}if (!${wirePred}) return _FAIL;`);
            wireRes = expr;
          } else {
            wireRes = this.emitDecodeNode(node.wire, expr, out, ind, inLazy);
          }
          const decVar = this.v("_cd");
          out.push(
            `${ind}const ${decVar}${this.tsTypes ? ": unknown" : ""} = ${this.emitBuiltinCodecDecodeExpr(node.builtin, wireRes)};`,
          );
          return this.emitDecodeNode(node.domain, decVar, out, ind, inLazy);
        }
        const wireRes = this.emitDecodeNode(node.wire, expr, out, ind, inLazy);
        const decVar = this.v("_cd");
        out.push(`${ind}let ${decVar}${this.tsTypes ? ": unknown" : ""};`);
        out.push(
          `${ind}try { ${decVar} = ${this.depExpr(node.decode)}.call(undefined, ${wireRes}); } catch { return _FAIL; }`,
        );
        return this.emitDecodeNode(node.domain, decVar, out, ind, inLazy);
      }
      case "transform": {
        const innerRes = this.emitDecodeNode(node.inner, expr, out, ind, inLazy);
        if (node.builtin !== undefined) {
          const innerAlreadyStr =
            node.inner.kind === "string" ||
            (node.inner.kind === "transform" && node.inner.builtin !== undefined);
          const trVar = this.v("_tr");
          out.push(
            `${ind}const ${trVar} = ${this.emitBuiltinTransformExpr(node.builtin, innerRes, !innerAlreadyStr)};`,
          );
          return trVar;
        }
        const trVar = this.v("_tr");
        out.push(`${ind}let ${trVar}${this.tsTypes ? ": unknown" : ""};`);
        out.push(
          `${ind}try { ${trVar} = ${this.depExpr(node.fn)}.call(undefined, ${innerRes}); } catch { return _FAIL; }`,
        );
        return this.emitDecodeNode(node.output, trVar, out, ind, inLazy);
      }
      case "lazy": {
        const lv = this.v("_lz");
        const fn = this.lazyHelper(node.id, "dec");
        out.push(`${ind}const ${lv} = ${fn}(${expr}${this.depthArg(inLazy)});`);
        out.push(`${ind}if (${lv} === _FAIL) return _FAIL;`);
        return lv;
      }
      default:
        return expr;
    }
  }

  private emitCollection(
    node: Extract<IRNode, { kind: "array" | "tuple" | "record" | "set" | "map" }>,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    mode: "decode" | "encode",
  ): string {
    const convert =
      mode === "decode" ? this.emitDecodeNode.bind(this) : this.emitEncodeNode.bind(this);
    switch (node.kind) {
      case "array": {
        const conds = [`!Array.isArray(${expr})`];
        if (node.min !== undefined && node.max !== undefined && node.min === node.max) {
          conds.push(`${expr}.length !== ${node.min}`);
        } else {
          if (node.min !== undefined) conds.push(`${expr}.length < ${node.min}`);
          if (node.max !== undefined) conds.push(`${expr}.length > ${node.max}`);
        }
        out.push(`${ind}if (${conds.join(" || ")}) return _FAIL;`);
        const arrOut = this.v("_arr");
        const lenVar = this.v("_len");
        const iVar = this.v("_i");
        const itemPure = isNodePureIdentity(node.item, this.analyzed.lazyDefs, mode);
        out.push(`${ind}const ${lenVar} = ${expr}.length;`);
        out.push(`${ind}const ${arrOut} = new Array${this.tsTypes ? "<unknown>" : ""}(${lenVar});`);
        out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${lenVar}; ${iVar}++) {`);
        const itVar = this.v("_it");
        out.push(`${ind}  const ${itVar}${this.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
        if (itemPure) {
          this.emitIsCheck(node.item, itVar, out, `${ind}  `, inLazy, false, "return _FAIL;");
          out.push(`${ind}  ${arrOut}[${iVar}] = ${itVar};`);
        } else {
          const converted = convert(node.item, itVar, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${arrOut}[${iVar}] = ${converted};`);
        }
        out.push(`${ind}}`);
        if (node.unique) {
          out.push(`${ind}if (!${this.useHelper("hasUniqueItems")}(${arrOut})) return _FAIL;`);
        }
        if (!canReturnSameRef(node.item)) return arrOut;
        const shared = this.v("_shared");
        out.push(`${ind}const ${shared}=${this.useHelper("shareUnchanged")}(${expr},${arrOut});`);
        return shared;
      }
      case "tuple": {
        const lenCheck =
          node.rest === undefined
            ? `${expr}.length !== ${node.items.length}`
            : `${expr}.length < ${node.items.length}`;
        out.push(`${ind}if (!Array.isArray(${expr}) || ${lenCheck}) return _FAIL;`);
        const arrOut = this.v("_tup");
        out.push(
          `${ind}const ${arrOut} = new Array${this.tsTypes ? "<unknown>" : ""}(${expr}.length);`,
        );
        for (let i = 0; i < node.items.length; i++) {
          const tv = this.v("_t");
          out.push(`${ind}const ${tv}${this.tsTypes ? ": unknown" : ""} = ${expr}[${i}];`);
          const dr = convert(node.items[i]!, tv, out, ind, inLazy);
          out.push(`${ind}${arrOut}[${i}] = ${dr};`);
        }
        if (node.rest !== undefined) {
          const iVar = this.v("_i");
          const lenVar = this.v("_len");
          const rv = this.v("_rt");
          out.push(
            `${ind}for (let ${iVar} = ${node.items.length}, ${lenVar} = ${expr}.length; ${iVar} < ${lenVar}; ${iVar}++) {`,
          );
          out.push(`${ind}  const ${rv}${this.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
          const dr = convert(node.rest, rv, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${arrOut}[${iVar}] = ${dr};`);
          out.push(`${ind}}`);
        }
        return arrOut;
      }
      case "record": {
        out.push(
          `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) return _FAIL;`,
        );
        if (node.plainObject) {
          const pVar = this.v("_rp");
          out.push(
            `${ind}const ${pVar}${this.tsTypes ? ": unknown" : ""} = Object.getPrototypeOf(${expr});`,
          );
          out.push(`${ind}if (${pVar} !== Object.prototype && ${pVar} !== null) return _FAIL;`);
        }
        const objVar = this.emitObjCast(expr, out, ind, "_rec");
        const recOut = this.v("_ro");
        const keysVar = this.v("_ks");
        const iVar = this.v("_i");
        const kVar = this.v("_k");
        const rv = this.v("_rv");
        out.push(`${ind}const ${keysVar} = Object.keys(${objVar});`);
        if (node.minProps !== undefined) {
          out.push(`${ind}if (${keysVar}.length < ${node.minProps}) return _FAIL;`);
        }
        if (node.maxProps !== undefined) {
          out.push(`${ind}if (${keysVar}.length > ${node.maxProps}) return _FAIL;`);
        }
        out.push(`${ind}const ${recOut}${this.tsTypes ? ": Record<string, unknown>" : ""} = {};`);
        out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${keysVar}.length; ${iVar}++) {`);
        out.push(`${ind}  const ${kVar} = ${keysVar}[${iVar}]${this.tsTypes ? "!" : ""};`);
        const dk = convert(node.key, kVar, out, `${ind}  `, inLazy);
        out.push(`${ind}  const ${rv} = ${objVar}[${kVar}];`);
        const dv = convert(node.value, rv, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${this.useHelper("setSafeProp")}(${recOut}, String(${dk}), ${dv});`);
        out.push(`${ind}}`);
        if (!isNodePureIdentity(node.key, this.analyzed.lazyDefs, mode))
          out.push(`${ind}if (Object.keys(${recOut}).length !== ${keysVar}.length) return _FAIL;`);
        return recOut;
      }
      case "map": {
        const conds = [`!(${expr} instanceof Map)`];
        if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
        out.push(`${ind}if (${conds.join(" || ")}) return _FAIL;`);
        const outMap = this.v("_mo");
        const kVar = this.v("_mk");
        const vVar = this.v("_mv");
        out.push(`${ind}const ${outMap} = new Map${this.tsTypes ? "<unknown, unknown>" : ""}();`);
        out.push(`${ind}for (const [${kVar}, ${vVar}] of ${expr}.entries()) {`);
        const dk = convert(node.key, kVar, out, `${ind}  `, inLazy);
        const dv = convert(node.value, vVar, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${outMap}.set(${dk}, ${dv});`);
        out.push(`${ind}}`);
        if (node.min !== undefined && node.min > 1)
          out.push(`${ind}if (${outMap}.size < ${node.min}) return _FAIL;`);
        return outMap;
      }
      case "set": {
        const conds = [`!(${expr} instanceof Set)`];
        if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
        out.push(`${ind}if (${conds.join(" || ")}) return _FAIL;`);
        const outSet = this.v("_so");
        const itVar = this.v("_sv");
        out.push(`${ind}const ${outSet} = new Set${this.tsTypes ? "<unknown>" : ""}();`);
        out.push(`${ind}for (const ${itVar} of ${expr}.values()) {`);
        const di = convert(node.item, itVar, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${outSet}.add(${di});`);
        out.push(`${ind}}`);
        if (node.min !== undefined && node.min > 1)
          out.push(`${ind}if (${outSet}.size < ${node.min}) return _FAIL;`);
        return outSet;
      }
    }
  }

  // Count projected keys without replaying converters. A hidden declared
  // field becomes enumerable, just like a default materialized on decode.
  private emitObjectBounds(
    node: ObjectNode,
    obj: string,
    keys: string,
    out: string[],
    ind: string,
    cold: boolean,
  ): void {
    const message = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
    const check = (terms: string[], op: "<" | ">", limit: number) => {
      const code = op === "<" ? "too_small" : "too_big";
      const expected = op === "<" ? ">=" : "<=";
      const fail = cold
        ? `{ issues.push({ path:[...path], code:"${code}", expected:"${expected} ${limit} keys"${message} }); return false; }`
        : "return _FAIL;";
      out.push(`${ind}if (${terms.join(" + ") || "0"} ${op} ${limit}) ${fail}`);
    };
    const has = (key: string) => this.hasOwn(obj, JSON.stringify(key));
    const needsMin = node.extraKeys === "strip" && node.minProps !== undefined && node.minProps > 0;
    const needsMax =
      node.maxProps !== undefined &&
      (node.extraKeys === "passthrough" || node.props.length > node.maxProps);
    if (!needsMin && !needsMax) return;
    const terms = node.props.map((p) => {
      const present = !p.optional || hasPropertyDefault(p.schema) ? "true" : has(p.key);
      if (node.extraKeys !== "passthrough")
        return present === "true" ? "1" : `(${present} ? 1 : 0)`;
      return `(${present} && !Object.prototype.propertyIsEnumerable.call(${obj}, ${JSON.stringify(p.key)}) ? 1 : 0)`;
    });
    if (node.extraKeys === "passthrough") terms.unshift(`${keys}.length`);
    if (needsMin) check(terms, "<", node.minProps);
    if (needsMax) check(terms, ">", node.maxProps);
  }

  private emitObjectBody(
    node: ObjectNode,
    objVar: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    mode: "decode" | "encode",
    skipKey?: string,
    checkArray = false,
    extraOwnKeys?: readonly string[],
    skipKeyVal?: string,
  ): string {
    const convert =
      mode === "decode" ? this.emitDecodeNode.bind(this) : this.emitEncodeNode.bind(this);
    const side: "wire" | "domain" = mode === "decode" ? "wire" : "domain";

    type Binding = { key: string; valVar: string; hasVar?: string; bit?: number };
    const bindings: (Binding | undefined)[] = new Array<Binding | undefined>(node.props.length);
    const presence: string[] = [];

    const hasSafeProps =
      node.props.some((p) => p.key !== skipKey && isSafePlainKey(p.key)) ||
      (extraOwnKeys !== undefined && extraOwnKeys.some((k) => isSafePlainKey(k)));

    if (!hasSafeProps) {
      if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) return _FAIL;`);
      for (let pi = 0; pi < node.props.length; pi++) {
        const prop = node.props[pi]!;
        const access = propAccess(objVar, prop.key);
        if (prop.key === skipKey) {
          bindings[pi] = { key: prop.key, valVar: skipKeyVal ?? access };
          continue;
        }
        const keyJson = JSON.stringify(prop.key);
        const hasExpr = this.hasOwn(objVar, keyJson);
        const defaulted = hasPropertyDefault(prop.schema);
        if (mode === "decode" && defaulted) {
          const rawVar = this.v("_r");
          const hasVar = this.v("_h");
          out.push(`${ind}const ${hasVar} = ${hasExpr};`);
          out.push(`${ind}const ${rawVar} = ${hasVar} ? ${access} : undefined;`);
          const decoded = convert(prop.schema, rawVar, out, ind, inLazy);
          bindings[pi] = { key: prop.key, valVar: decoded };
        } else if (!prop.optional || defaulted) {
          const rawVar = this.v("_r");
          out.push(`${ind}if (!${hasExpr}) return _FAIL;`);
          out.push(`${ind}const ${rawVar} = ${access};`);
          const dr = convert(prop.schema, rawVar, out, ind, inLazy);
          bindings[pi] = { key: prop.key, valVar: dr };
        } else {
          const hasVar = this.v("_h");
          const valVar = this.v("_opt");
          out.push(`${ind}let ${hasVar} = false;`);
          out.push(`${ind}let ${valVar}${this.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}if (${hasExpr}) {`);
          const rawVar = this.v("_r");
          out.push(`${ind}  const ${rawVar} = ${access};`);
          const dr = convert(prop.schema, rawVar, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${valVar} = ${dr};`);
          out.push(`${ind}  ${hasVar} = true;`);
          out.push(`${ind}}`);
          bindings[pi] = { key: prop.key, valVar, hasVar, bit: 1 << presence.length };
          presence.push(hasVar);
        }
      }
    } else {
      type IndexedProp = { index: number; prop: ObjectNode["props"][number] };
      const preReqCheap: IndexedProp[] = [];
      const postProps: IndexedProp[] = [];
      const ownReqKeys: string[] = [];
      if (extraOwnKeys !== undefined) {
        for (const k of extraOwnKeys) {
          if (isSafePlainKey(k)) ownReqKeys.push(k);
        }
      }
      let needsPlainVar = false;

      for (let pi = 0; pi < node.props.length; pi++) {
        const prop = node.props[pi]!;
        if (prop.key === skipKey) {
          bindings[pi] = { key: prop.key, valVar: skipKeyVal ?? propAccess(objVar, prop.key) };
          continue;
        }
        const safe = isSafePlainKey(prop.key);
        const defaulted = hasPropertyDefault(prop.schema);
        const isReqNoDefault =
          mode === "decode" ? !prop.optional && !defaulted : !prop.optional || defaulted;
        if (isReqNoDefault && safe && !canAcceptUndefined(prop.schema, side)) {
          ownReqKeys.push(prop.key);
          if (
            isFastScalar(prop.schema, side) &&
            !isExpensiveScalar(prop.schema) &&
            isNodePureIdentity(prop.schema, this.analyzed.lazyDefs, mode)
          ) {
            preReqCheap.push({ index: pi, prop });
          } else {
            postProps.push({ index: pi, prop });
          }
        } else {
          if (safe) needsPlainVar = true;
          postProps.push({ index: pi, prop });
        }
      }

      const preReq = preReqCheap;
      let preloadedIndex = -1;
      let preloadedVar: string | undefined;
      if (preReq.length === 0) {
        const firstSafe = postProps.find(
          ({ prop }) =>
            isSafePlainKey(prop.key) &&
            (mode === "decode"
              ? !prop.optional && !hasPropertyDefault(prop.schema)
              : !prop.optional || hasPropertyDefault(prop.schema)),
        );
        if (firstSafe !== undefined) {
          preloadedIndex = firstSafe.index;
          preloadedVar = this.v("_r");
          out.push(`${ind}const ${preloadedVar} = ${propAccess(objVar, firstSafe.prop.key)};`);
        }
      }

      for (const { index, prop } of preReq) {
        const rawVar = this.v("_r");
        out.push(`${ind}const ${rawVar} = ${propAccess(objVar, prop.key)};`);
        const dr = convert(prop.schema, rawVar, out, ind, inLazy);
        bindings[index] = { key: prop.key, valVar: dr };
      }

      let plVar = "";
      if (needsPlainVar) {
        plVar = this.v("_pl");
        out.push(`${ind}const ${plVar} = Object.getPrototypeOf(${objVar}) === Object.prototype;`);
        if (ownReqKeys.length > 0) {
          const ownFn = this.emitOwnCheckFn(ownReqKeys);
          out.push(`${ind}if (!${plVar} && !${ownFn}(${objVar})) return _FAIL;`);
        }
      } else if (ownReqKeys.length > 0) {
        const ownFn = this.emitOwnCheckFn(ownReqKeys);
        out.push(
          `${ind}if (Object.getPrototypeOf(${objVar}) !== Object.prototype && !${ownFn}(${objVar})) return _FAIL;`,
        );
      }

      if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) return _FAIL;`);

      for (const { index, prop } of postProps) {
        const access = propAccess(objVar, prop.key);
        const keyJson = JSON.stringify(prop.key);
        const safe = isSafePlainKey(prop.key);
        const defaulted = hasPropertyDefault(prop.schema);
        const rawVar =
          index === preloadedIndex && preloadedVar !== undefined ? preloadedVar : this.v("_r");
        const loadLine =
          index === preloadedIndex && preloadedVar !== undefined
            ? null
            : `${ind}const ${rawVar} = ${access};`;

        if (mode === "decode" && defaulted) {
          if (safe) {
            out.push(
              `${ind}const ${rawVar} = ${plVar} || ${this.hasOwn(objVar, keyJson)} ? ${access} : undefined;`,
            );
          } else {
            const hasVar = this.v("_h");
            out.push(`${ind}const ${hasVar} = ${this.hasOwn(objVar, keyJson)};`);
            out.push(`${ind}const ${rawVar} = ${hasVar} ? ${access} : undefined;`);
          }
          const decoded = convert(prop.schema, rawVar, out, ind, inLazy);
          bindings[index] = { key: prop.key, valVar: decoded };
        } else if (!prop.optional || defaulted) {
          if (safe && !canAcceptUndefined(prop.schema, side)) {
            if (loadLine !== null) out.push(loadLine);
          } else if (safe) {
            out.push(
              `${ind}if (!(${plVar} ? ${keyJson} in ${objVar} : ${this.hasOwn(objVar, keyJson)})) return _FAIL;`,
            );
            if (loadLine !== null) out.push(loadLine);
          } else {
            out.push(`${ind}if (!${this.hasOwn(objVar, keyJson)}) return _FAIL;`);
            if (loadLine !== null) out.push(loadLine);
          }
          const dr = convert(prop.schema, rawVar, out, ind, inLazy);
          bindings[index] = { key: prop.key, valVar: dr };
        } else if (safe && !canAcceptUndefined(prop.schema, side)) {
          const hasVar = this.v("_h");
          const valVar = this.v("_opt");
          const r1 = this.v("_r");
          const r2 = this.v("_r");
          out.push(`${ind}let ${hasVar} = false;`);
          out.push(`${ind}let ${valVar}${this.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}const ${r1} = ${plVar} ? ${access} : undefined;`);
          out.push(
            `${ind}if (${r1} !== undefined || (${plVar} ? ${keyJson} in ${objVar} : ${this.hasOwn(objVar, keyJson)})) {`,
          );
          out.push(`${ind}  const ${r2} = ${plVar} ? ${r1} : ${access};`);
          const dr = convert(prop.schema, r2, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${valVar} = ${dr};`);
          out.push(`${ind}  ${hasVar} = true;`);
          out.push(`${ind}}`);
          bindings[index] = { key: prop.key, valVar, hasVar, bit: 1 << presence.length };
          presence.push(hasVar);
        } else {
          const hasExpr = safe
            ? `(${plVar} ? ${keyJson} in ${objVar} : ${this.hasOwn(objVar, keyJson)})`
            : this.hasOwn(objVar, keyJson);
          const hasVar = this.v("_h");
          const valVar = this.v("_opt");
          out.push(`${ind}let ${hasVar} = false;`);
          out.push(`${ind}let ${valVar}${this.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}if (${hasExpr}) {`);
          const r1 = this.v("_r");
          out.push(`${ind}  const ${r1} = ${access};`);
          const dr = convert(prop.schema, r1, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${valVar} = ${dr};`);
          out.push(`${ind}  ${hasVar} = true;`);
          out.push(`${ind}}`);
          bindings[index] = { key: prop.key, valVar, hasVar, bit: 1 << presence.length };
          presence.push(hasVar);
        }
      }
    }

    const finalBindings = bindings as Binding[];

    const needAllKeys =
      node.extraKeys === "reject" ||
      node.extraKeys === "passthrough" ||
      node.minProps !== undefined ||
      node.maxProps !== undefined;
    const ksVar = needAllKeys ? this.v("_ek") : "";
    if (needAllKeys) {
      out.push(`${ind}const ${ksVar} = Object.keys(${objVar});`);
      if (node.extraKeys === "reject") {
        this.rejectUnknown(node, ksVar, out, ind, "return _FAIL;");
      }
      if (node.minProps !== undefined) {
        out.push(`${ind}if (${ksVar}.length < ${node.minProps}) return _FAIL;`);
      }
      if (node.maxProps !== undefined) {
        out.push(`${ind}if (${ksVar}.length > ${node.maxProps}) return _FAIL;`);
      }
    }

    this.emitObjectBounds(node, objVar, ksVar, out, ind, false);
    const outVar = this.v("_out");
    // A callback may observe enumeration order. Emit fields in the same order
    // as the interpreter even when some keys are absent.
    const annotation = this.tsTypes ? ": Record<string, unknown>" : "";
    const literal = (mask: number) =>
      finalBindings
        .filter((b) => b.bit === undefined || (mask & b.bit) !== 0)
        .map((b) => `${objLiteralKey(b.key)}: ${b.valVar}`)
        .join(", ");
    if (presence.length === 0) {
      out.push(`${ind}const ${outVar}${annotation} = { ${literal(0)} };`);
    } else if (presence.length === 1 && node.extraKeys !== "passthrough") {
      out.push(
        `${ind}const ${outVar}${annotation} = ${presence[0]!} ? { ${literal(1)} } : { ${literal(0)} };`,
      );
    } else if (presence.length <= 3 && node.extraKeys !== "passthrough") {
      const mask = presence.map((flag, i) => `(${flag} ? ${1 << i} : 0)`).join(" | ");
      out.push(`${ind}let ${outVar}${annotation};`);
      out.push(`${ind}switch (${mask}) {`);
      const total = 1 << presence.length;
      for (let m = 0; m < total; m++) {
        const label = m === total - 1 ? "default" : `case ${m}`;
        out.push(`${ind}  ${label}: ${outVar} = { ${literal(m)} }; break;`);
      }
      out.push(`${ind}}`);
    } else {
      out.push(`${ind}const ${outVar}${annotation} = {};`);
      for (const b of finalBindings) {
        const guard = b.hasVar === undefined ? "" : `if (${b.hasVar}) `;
        const put =
          b.key === "__proto__"
            ? `${this.useHelper("setSafeProp")}(${outVar}, "__proto__", ${b.valVar})`
            : `${propAccess(outVar, b.key)} = ${b.valVar}`;
        out.push(`${ind}${guard}${put};`);
      }
    }

    if (node.extraKeys === "passthrough") {
      const iVar = this.v("_i");
      const kVar = this.v("_k");
      out.push(`${ind}  for (let ${iVar} = 0; ${iVar} < ${ksVar}.length; ${iVar}++) {`);
      out.push(`${ind}    const ${kVar} = ${ksVar}[${iVar}]${this.tsTypes ? "!" : ""};`);
      out.push(
        `${ind}    if (!${this.hasOwn(outVar, kVar)}) ${this.useHelper("setSafeProp")}(${outVar}, ${kVar}, ${objVar}[${kVar}]);`,
      );
      out.push(`${ind}  }`);
      const shared = this.v("_shared");
      out.push(`${ind}const ${shared}=${this.useHelper("shareUnchanged")}(${objVar},${outVar});`);
      return shared;
    }

    return outVar;
  }

  private emitResidualObjectDecSubFn(node: ObjectNode, skipKey: string): string {
    const key = this.residualObjectKey(node, skipKey);
    const cached = this.decResidualCache.get(key);
    if (cached !== undefined) return cached;
    this.usesFailSentinel = true;
    const id = this.fnName("decr");
    this.decResidualCache.set(key, id);
    const inDepth = this.hasLazy;
    const bodyLines: string[] = [];
    const outExpr = this.emitObjectBody(
      node,
      "v",
      bodyLines,
      "  ",
      inDepth,
      "decode",
      skipKey,
      false,
      isSafePlainKey(skipKey) ? [skipKey] : undefined,
    );
    bodyLines.push(`  return ${outExpr};`);
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? "v: _Obj" : "v"}${depthParam}`;
    const ret = this.tsTypes ? ": unknown" : "";
    this.helperFns.push([`function ${id}(${param})${ret} {`, ...bodyLines, "}"].join("\n"));
    return id;
  }

  private emitUnionDecode(
    union: UnionNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ): string {
    const { options } = union;
    const plan = synthesizeUnionDispatch(union, "wire");
    const branchCallCache = new Map<number, { readonly fn: string; readonly arg: string }>();
    const getBranchCall = (idx: number): { readonly fn: string; readonly arg: string } => {
      let cached = branchCallCache.get(idx);
      if (cached === undefined) {
        const opt = options[idx]!;
        cached = { fn: this.emitDecSubFn(opt), arg: this.subDepthArg(opt, inLazy) };
        branchCallCache.set(idx, cached);
      }
      return cached;
    };

    if (plan.catchAllIndices.length > 0) {
      const resVar = this.v("_ur");
      out.push(`${ind}let ${resVar}${this.tsTypes ? ": unknown" : ""} = _FAIL;`);
      for (let i = 0; i < options.length; i++) {
        const b = getBranchCall(i);
        out.push(`${ind}if (${resVar} === _FAIL) ${resVar} = ${b.fn}(${expr}${b.arg});`);
      }
      out.push(`${ind}if (${resVar} === _FAIL) return _FAIL;`);
      return resVar;
    }

    if (plan.byType.size === 1 && plan.byType.has("object") && plan.objectPlan !== undefined) {
      if (plan.objectPlan.kind === "discriminated" && isSafePlainKey(plan.objectPlan.key)) {
        const fastRes = this.tryEmitUniformDiscriminatedDecode(
          plan.objectPlan,
          options,
          expr,
          out,
          ind,
          inLazy,
        );
        if (fastRes !== null) return fastRes;
      }
      out.push(
        `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) return _FAIL;`,
      );
      const objVar = this.emitObjCast(expr, out, ind, "_uo");
      const ex = plan.objectPlan.kind === "linear";
      const localRes = this.v("_ur");
      out.push(`${ind}let ${localRes}${this.tsTypes ? ": unknown" : ""}${ex ? "" : " = _FAIL"};`);
      this.emitObjectDecisionDecode(
        plan.objectPlan,
        options,
        objVar,
        getBranchCall,
        localRes,
        out,
        ind,
        inLazy,
      );
      out.push(`${ind}if (${localRes} === _FAIL) return _FAIL;`);
      return localRes;
    }

    const resVar = this.v("_ur");
    out.push(`${ind}let ${resVar}${this.tsTypes ? ": unknown" : ""} = _FAIL;`);
    const nullGroup = plan.byType.get("null");
    const arrGroup = plan.byType.get("array");
    const primTags: readonly RootTypeTag[] = ["string", "number", "boolean", "bigint", "undefined"];
    const activePrimTags = primTags.filter((t) => (plan.byType.get(t)?.length ?? 0) > 0);
    const objIndices = plan.byType.get("object");
    const hasSwitch =
      activePrimTags.length > 0 || (objIndices !== undefined && objIndices.length > 0);

    let openedIf = false;
    if (nullGroup !== undefined && nullGroup.length > 0) {
      out.push(`${ind}if (${expr} === null) {`);
      this.emitBranchGroupDecode(nullGroup, expr, getBranchCall, resVar, out, `${ind}  `);
      openedIf = true;
    } else if (hasSwitch || (arrGroup !== undefined && arrGroup.length > 0)) {
      out.push(`${ind}if (${expr} === null) { return _FAIL;`);
      openedIf = true;
    }
    if (arrGroup !== undefined && arrGroup.length > 0) {
      out.push(`${ind}${openedIf ? "} else " : ""}if (Array.isArray(${expr})) {`);
      this.emitBranchGroupDecode(arrGroup, expr, getBranchCall, resVar, out, `${ind}  `);
      openedIf = true;
    } else if (objIndices !== undefined && objIndices.length > 0) {
      out.push(`${ind}${openedIf ? "} else " : ""}if (Array.isArray(${expr})) { return _FAIL;`);
      openedIf = true;
    }
    if (hasSwitch) {
      const subInd = openedIf ? `${ind}  ` : ind;
      if (openedIf) out.push(`${ind}} else {`);
      out.push(`${subInd}switch (typeof ${expr}) {`);
      for (const tag of activePrimTags) {
        out.push(`${subInd}  case "${tag}":`);
        this.emitBranchGroupDecode(
          plan.byType.get(tag),
          expr,
          getBranchCall,
          resVar,
          out,
          `${subInd}    `,
        );
        out.push(`${subInd}    break;`);
      }
      if (objIndices !== undefined && objIndices.length > 0) {
        out.push(`${subInd}  case "object": {`);
        const objVar = this.emitObjCast(expr, out, `${subInd}    `, "_uo");
        if (plan.objectPlan !== undefined) {
          this.emitObjectDecisionDecode(
            plan.objectPlan,
            options,
            objVar,
            getBranchCall,
            resVar,
            out,
            `${subInd}    `,
            inLazy,
          );
        } else {
          this.emitBranchGroupDecode(objIndices, expr, getBranchCall, resVar, out, `${subInd}    `);
        }
        out.push(`${subInd}    break;`);
        out.push(`${subInd}  }`);
      }
      out.push(`${subInd}}`);
    }
    if (openedIf) out.push(`${ind}}`);
    out.push(`${ind}if (${resVar} === _FAIL) return _FAIL;`);
    return resVar;
  }

  private emitBranchGroupDecode(
    indices: readonly number[] | undefined,
    expr: string,
    getBranchCall: (idx: number) => { readonly fn: string; readonly arg: string },
    resVar: string,
    out: string[],
    ind: string,
  ): void {
    if (indices === undefined || indices.length === 0) return;
    for (let i = 0; i < indices.length; i++) {
      const b = getBranchCall(indices[i]!);
      if (i === 0) out.push(`${ind}${resVar} = ${b.fn}(${expr}${b.arg});`);
      else out.push(`${ind}if (${resVar} === _FAIL) ${resVar} = ${b.fn}(${expr}${b.arg});`);
    }
  }

  private tryEmitUniformDiscriminatedDecode(
    plan: Extract<ObjectDecisionPlan, { kind: "discriminated" }>,
    options: readonly IRNode[],
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ): string | null {
    if (plan.cases.length === 0) return null;
    let firstNode: ObjectNode | undefined;
    let firstKey: string | undefined;
    const allStrings = plan.cases.every((c) => typeof c.value === "string");
    for (const c of plan.cases) {
      const objNode = objectBranch(options[c.branchIndex]!);
      if (objNode === undefined) return null;
      const rk = this.residualObjectKey(objNode, plan.key);
      if (firstKey === undefined) {
        firstKey = rk;
        firstNode = objNode;
      } else if (rk !== firstKey) {
        return null;
      }
    }
    if (firstNode === undefined) return null;
    out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) return _FAIL;`);
    const objVar = this.emitObjCast(expr, out, ind, "_uo");
    const dk = this.v("_dk");
    out.push(`${ind}const ${dk} = ${propAccess(objVar, plan.key)};`);
    if (this.targetEngine === "v8" && allStrings && plan.cases.length > 4) {
      const tbl = this.emitTagSet(plan.cases.map((c) => String(c.value)));
      out.push(`${ind}if (typeof ${dk} !== "string" || ${tbl}[${dk}] !== 1) return _FAIL;`);
    } else if (plan.cases.length > 4) {
      out.push(`${ind}switch (${dk}) {`);
      for (const c of plan.cases) out.push(`${ind}  case ${serializeLiteral(c.value)}:`);
      out.push(`${ind}    break;`);
      out.push(`${ind}  default: return _FAIL;`);
      out.push(`${ind}}`);
    } else {
      const cond = plan.cases.map((c) => `${dk} !== ${serializeLiteral(c.value)}`).join(" && ");
      out.push(`${ind}if (${cond}) return _FAIL;`);
    }
    return this.emitObjectBody(
      firstNode,
      objVar,
      out,
      ind,
      inLazy,
      "decode",
      plan.key,
      true,
      [plan.key],
      dk,
    );
  }

  private emitObjectDecisionDecode(
    plan: ObjectDecisionPlan,
    options: readonly IRNode[],
    objVar: string,
    getBranchCall: (idx: number) => { readonly fn: string; readonly arg: string },
    resVar: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ): void {
    switch (plan.kind) {
      case "discriminated": {
        const keyExpr = propAccess(objVar, plan.key);
        const keyJson = JSON.stringify(plan.key);
        const dArg = this.hasLazy && inLazy ? ", _depth" : "";

        const resolvedCases: { readonly value: LiteralValue; readonly fn: string }[] = [];
        let canUseResidual = true;
        for (const c of plan.cases) {
          const objNode = objectBranch(options[c.branchIndex]!);
          if (objNode === undefined) {
            canUseResidual = false;
            break;
          }
          resolvedCases.push({
            value: c.value,
            fn: this.emitResidualObjectDecSubFn(objNode, plan.key),
          });
        }

        if (canUseResidual) {
          const safeKey = isSafePlainKey(plan.key);
          const allStrings = resolvedCases.every((c) => typeof c.value === "string");
          const innerInd = `${ind}  `;
          if (this.targetEngine === "v8" && allStrings && resolvedCases.length > 8) {
            const tblName = this.fnName("dtd");
            const entries = resolvedCases.map(
              (c) => `  ${objLiteralKey(String(c.value))}: ${c.fn}`,
            );
            const fnSig = this.hasLazy
              ? "(v: _Obj, _depth?: number) => unknown"
              : "(v: _Obj) => unknown";
            const tblDecl = this.tsTypes
              ? `const ${tblName}: Record<string, ${fnSig}> = Object.assign(Object.create(null) as Record<string, ${fnSig}>, {\n${entries.join(",\n")}\n});`
              : `const ${tblName} = Object.assign(Object.create(null), {\n${entries.join(",\n")}\n});`;
            this.helperFns.push(tblDecl);
            const dk = this.v("_dk");
            const df = this.v("_df");
            if (!safeKey) out.push(`${ind}if (${this.hasOwn(objVar, keyJson)}) {`);
            const bInd = safeKey ? ind : innerInd;
            out.push(`${bInd}const ${dk} = ${keyExpr};`);
            out.push(`${bInd}if (typeof ${dk} === "string") {`);
            out.push(`${bInd}  const ${df} = ${tblName}[${dk}];`);
            out.push(`${bInd}  if (${df} !== undefined) ${resVar} = ${df}(${objVar}${dArg});`);
            out.push(`${bInd}}`);
            if (!safeKey) out.push(`${ind}}`);
            return;
          }

          if (!safeKey) out.push(`${ind}if (${this.hasOwn(objVar, keyJson)}) {`);
          const bInd = safeKey ? ind : innerInd;
          const groups = new Map<string, LiteralValue[]>();
          for (const c of resolvedCases) {
            const list = groups.get(c.fn) ?? [];
            list.push(c.value);
            groups.set(c.fn, list);
          }
          out.push(`${bInd}switch (${keyExpr}) {`);
          for (const [fn, vals] of groups) {
            for (const val of vals) {
              out.push(`${bInd}  case ${serializeLiteral(val)}:`);
            }
            out.push(`${bInd}    ${resVar} = ${fn}(${objVar}${dArg});`);
            out.push(`${bInd}    break;`);
          }
          out.push(`${bInd}}`);
          if (!safeKey) out.push(`${ind}}`);
          return;
        }

        out.push(`${ind}switch (${keyExpr}) {`);
        for (const c of plan.cases) {
          const b = getBranchCall(c.branchIndex);
          out.push(`${ind}  case ${serializeLiteral(c.value)}:`);
          out.push(`${ind}    ${resVar} = ${b.fn}(${objVar}${b.arg});`);
          out.push(`${ind}    break;`);
        }
        out.push(`${ind}}`);
        return;
      }
      case "key-type": {
        const kv = this.v("_kt");
        out.push(`${ind}const ${kv} = ${propAccess(objVar, plan.key)};`);
        const nullBucket = plan.buckets.find((b) => b.tag === "null");
        const arrBucket = plan.buckets.find((b) => b.tag === "array");
        const otherBuckets = plan.buckets.filter((b) => b.tag !== "null" && b.tag !== "array");
        let opened = false;
        if (nullBucket !== undefined) {
          out.push(`${ind}if (${kv} === null) {`);
          this.emitObjectDecisionDecode(
            nullBucket.plan,
            options,
            objVar,
            getBranchCall,
            resVar,
            out,
            `${ind}  `,
            inLazy,
          );
          opened = true;
        }
        if (arrBucket !== undefined) {
          out.push(`${ind}${opened ? "} else " : ""}if (Array.isArray(${kv})) {`);
          this.emitObjectDecisionDecode(
            arrBucket.plan,
            options,
            objVar,
            getBranchCall,
            resVar,
            out,
            `${ind}  `,
            inLazy,
          );
          opened = true;
        }
        if (otherBuckets.length > 0) {
          const subInd = opened ? `${ind}  ` : ind;
          if (opened) out.push(`${ind}} else {`);
          else if (otherBuckets.some((b) => b.tag === "object")) {
            out.push(`${ind}if (${kv} !== null && !Array.isArray(${kv})) {`);
            opened = true;
          }
          const swInd = opened ? `${ind}  ` : subInd;
          out.push(`${swInd}switch (typeof ${kv}) {`);
          for (const b of otherBuckets) {
            out.push(`${swInd}  case "${b.tag}": {`);
            this.emitObjectDecisionDecode(
              b.plan,
              options,
              objVar,
              getBranchCall,
              resVar,
              out,
              `${swInd}    `,
              inLazy,
            );
            out.push(`${swInd}    break;`);
            out.push(`${swInd}  }`);
          }
          out.push(`${swInd}}`);
        }
        if (opened) out.push(`${ind}}`);
        return;
      }
      case "linear":
        this.emitBranchGroupDecode(plan.branchIndices, objVar, getBranchCall, resVar, out, ind);
        return;
    }
  }

  // ==========================================================================
  // 3. Emit standalone Cold Error Collectors (shared for BOTH `decode` & `encode`!)
  // ==========================================================================
  emitColdFn(
    fnId: string,
    node: IRNode,
    mode: "decode" | "encode",
    isLazyDef = false,
    isSubFn = false,
  ): string {
    const inDepth = isLazyDef || (isSubFn && this.hasLazy);
    const bodyLines: string[] = [];
    if (isLazyDef) {
      bodyLines.push(
        `  if (_depth > ${this.maxDepth}) { issues.push({ path: [...path], code: "too_big", message: "max depth (${this.maxDepth}) exceeded" }); return false; }`,
      );
    }
    this.emitColdNode(node, "v", bodyLines, "  ", mode, inDepth);
    const joined = bodyLines.join("\n");
    const vName = /\bv\b/.test(joined) ? "v" : "_v";
    const pName = /\bpath\b/.test(joined) ? "path" : "_path";
    const iName = /\bissues\b/.test(joined) ? "issues" : "_issues";
    const depthParam = inDepth ? ", _depth = 0" : "";
    const params = this.tsTypes
      ? `${vName}: unknown, ${pName}: (string | number)[], ${iName}: ${ISSUE_TYPE}[]${depthParam}`
      : `${vName}, ${pName}, ${iName}${depthParam}`;
    const ret = this.tsTypes ? ": boolean" : "";
    return [`function ${fnId}(${params})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n");
  }

  private emitColdSubFn(node: IRNode, mode: "decode" | "encode"): string {
    if (
      mode === "encode" &&
      this.includeDecode &&
      !this.hasLazy &&
      !hasDistinctEncodeCold(node, this.analyzed.lazyDefs)
    )
      mode = "decode";
    const tag = mode === "decode" ? "cold" : "coldEnc";
    if (node.kind === "lazy") return this.lazyHelper(node.id, tag);
    const key = `${mode}:${this.nodeKey(node)}`;
    const cached = this.coldSubCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName(tag);
    this.coldSubCache.set(key, id);
    this.helperFns.push(this.emitColdFn(id, node, mode, false, true));
    return id;
  }

  private canFastSkipCold(node: IRNode, mode: "decode" | "encode"): boolean {
    // A domain guard cannot prove successful conversion of a container.
    // Skip replay only for identity checks without user code or recursion.
    return (
      isNodePureIdentity(node, this.analyzed.lazyDefs, mode) &&
      !walkNodes(
        node,
        (n) =>
          n.kind === "refine" ||
          n.kind === "custom" ||
          n.kind === "lazy" ||
          n.kind === "instanceof",
        this.analyzed.lazyDefs,
        mode,
      )
    );
  }

  private emitFastLeafPassExpr(node: IRNode, expr: string): string | null {
    switch (node.kind) {
      case "optional":
      case "readonly":
        return this.emitFastLeafPassExpr(node.inner, expr);
      case "string": {
        const conds: string[] = [`typeof ${expr} === "string"`];
        if (node.min !== undefined && node.max !== undefined && node.min === node.max) {
          conds.push(`${expr}.length === ${node.min}`);
        } else {
          if (node.min !== undefined) conds.push(`${expr}.length >= ${node.min}`);
          if (node.max !== undefined) conds.push(`${expr}.length <= ${node.max}`);
        }
        if (node.startsWith !== undefined) {
          conds.push(`${expr}.startsWith(${JSON.stringify(node.startsWith)})`);
        }
        if (node.endsWith !== undefined) {
          conds.push(`${expr}.endsWith(${JSON.stringify(node.endsWith)})`);
        }
        if (node.includes !== undefined) {
          conds.push(`${expr}.includes(${JSON.stringify(node.includes)})`);
        }
        if (node.format !== undefined) {
          for (const c of this.emitFormatCondition(node.format, expr)) {
            conds.push(c.startsWith("!") ? c.slice(1) : `!(${c})`);
          }
        }
        if (node.pattern !== undefined) conds.push(`${this.reName(node.pattern)}.test(${expr})`);
        return conds.join(" && ");
      }
      case "number": {
        const conds: string[] = [`typeof ${expr} === "number"`];
        if (node.safeInt) conds.push(`Number.isSafeInteger(${expr})`);
        else if (node.int) {
          conds.push(
            this.targetEngine === "v8" ? `${expr} % 1 === 0` : `Number.isInteger(${expr})`,
          );
        } else if (node.finite) conds.push(`Number.isFinite(${expr})`);
        else conds.push(`!Number.isNaN(${expr})`);
        if (node.min !== undefined) conds.push(`${expr} >= ${node.min}`);
        if (node.max !== undefined) conds.push(`${expr} <= ${node.max}`);
        if (node.exclusiveMin !== undefined) conds.push(`${expr} > ${node.exclusiveMin}`);
        if (node.exclusiveMax !== undefined) conds.push(`${expr} < ${node.exclusiveMax}`);
        if (node.multipleOf !== undefined) {
          conds.push(`${this.useHelper("checkMultipleOf")}(${expr}, ${node.multipleOf})`);
        }
        return conds.join(" && ");
      }
      case "boolean":
        return `typeof ${expr} === "boolean"`;
      case "literal":
        return node.value === undefined ? null : `${expr} === ${serializeLiteral(node.value)}`;
      case "enum":
        return `(${node.values.map((val) => `${expr} === ${serializeLiteral(val)}`).join(" || ")})`;
      default:
        return null;
    }
  }

  private emitObjectBodyCold(
    node: ObjectNode,
    objVar: string,
    out: string[],
    ind: string,
    mode: "decode" | "encode",
    inLazy: boolean,
    skipKey?: string,
  ): void {
    const mf = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
    const props = skipKey === undefined ? node.props : node.props.filter((p) => p.key !== skipKey);
    const hasConstraints =
      props.length > 0 ||
      node.extraKeys === "reject" ||
      node.minProps !== undefined ||
      node.maxProps !== undefined;
    if (!hasConstraints) return;
    const okVar = this.v("_ok");
    out.push(`${ind}let ${okVar} = true;`);
    if (props.length >= 10 && !this.hasLazy && !props.some((p) => hasPropertyDefault(p.schema))) {
      const psVar = this.v("_ps");
      const iVar = this.v("_i");
      const eVar = this.v("_e");
      const entries = props.map((prop) => {
        const subFn = this.emitColdSubFn(prop.schema, mode);
        const isReq =
          mode === "encode" ? !prop.optional || hasPropertyDefault(prop.schema) : !prop.optional;
        const msg = fieldMessage(prop.schema);
        return `[${JSON.stringify(prop.key)}, ${subFn}, ${isReq ? "true" : "false"}${msg === undefined ? "" : ", " + JSON.stringify(msg)}]`;
      });
      const psType = this.tsTypes
        ? `: readonly (readonly [string, (v: unknown, p: (string | number)[], i: ${ISSUE_TYPE}[]) => boolean, boolean,string?])[]`
        : "";
      out.push(`${ind}const ${psVar}${psType} = [${entries.join(", ")}];`);
      out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${psVar}.length; ${iVar}++) {`);
      out.push(`${ind}  const ${eVar} = ${psVar}[${iVar}]${this.tsTypes ? "!" : ""};`);
      out.push(`${ind}  if (${this.hasOwn(objVar, eVar + "[0]")}) {`);
      out.push(`${ind}    path.push(${eVar}[0]);`);
      out.push(`${ind}    if (!${eVar}[1](${objVar}[${eVar}[0]], path, issues)) ${okVar} = false;`);
      out.push(`${ind}    path.pop();`);
      out.push(`${ind}  } else if (${eVar}[2]) {`);
      out.push(
        `${ind}    issues.push({ path: [...path, ${eVar}[0]], code: "missing_key", expected: ${eVar}[0], ...(${eVar}[3]!==undefined?{message:${eVar}[3]}:{}) });`,
      );
      out.push(`${ind}    ${okVar} = false;`);
      out.push(`${ind}  }`);
      out.push(`${ind}}`);
    } else {
      const side: "wire" | "domain" = mode === "decode" ? "wire" : "domain";
      const fastSkipInfo = props.map((prop) => {
        const applyDefault = mode === "decode" && hasPropertyDefault(prop.schema);
        if (
          applyDefault ||
          !isSafePlainKey(prop.key) ||
          canAcceptUndefined(prop.schema, side) ||
          !this.canFastSkipCold(prop.schema, mode)
        ) {
          return null;
        }
        return prop;
      });
      const firstFastIdx = fastSkipInfo.findIndex((x) => x !== null);
      let plVar = "";
      let firstFv = "";
      if (firstFastIdx !== -1) {
        firstFv = this.v("_fv");
        out.push(`${ind}const ${firstFv} = ${propAccess(objVar, props[firstFastIdx]!.key)};`);
        plVar = this.v("_pl");
        out.push(`${ind}const ${plVar} = Object.getPrototypeOf(${objVar}) === Object.prototype;`);
      }

      for (let pi = 0; pi < props.length; pi++) {
        const prop = props[pi]!;
        const keyJson = JSON.stringify(prop.key);
        const subFn = this.emitColdSubFn(prop.schema, mode);
        const isReq =
          mode === "encode" ? !prop.optional || hasPropertyDefault(prop.schema) : !prop.optional;
        const applyDefault = mode === "decode" && hasPropertyDefault(prop.schema);
        const present = this.hasOwn(objVar, keyJson);
        const raw = propAccess(objVar, prop.key);
        const value = applyDefault ? `${present} ? ${raw} : undefined` : raw;

        if (fastSkipInfo[pi] !== null) {
          const fv = pi === firstFastIdx ? firstFv : this.v("_fv");
          if (pi !== firstFastIdx) out.push(`${ind}const ${fv} = ${raw};`);
          let passExpr = this.emitFastLeafPassExpr(prop.schema, fv);
          if (passExpr === null) {
            const isFn = this.emitIsSubFn(prop.schema);
            passExpr = `${isFn}(${fv}${this.subDepthArg(prop.schema, inLazy)})`;
          }
          const skipCond = isReq
            ? `${plVar} && ${passExpr}`
            : `${plVar} && (${fv} === undefined ? !(${keyJson} in ${objVar}) : (${passExpr}))`;
          out.push(`${ind}if (!(${skipCond})) {`);
          out.push(`${ind}  if (${plVar} ? ${keyJson} in ${objVar} : ${present}) {`);
          out.push(`${ind}    path.push(${keyJson});`);
          out.push(
            `${ind}    if (!${subFn}(${fv}, path, issues${this.subDepthArg(prop.schema, inLazy)})) ${okVar} = false;`,
          );
          out.push(`${ind}    path.pop();`);
          if (isReq) {
            const msg = fieldMessage(prop.schema);
            out.push(`${ind}  } else {`);
            out.push(
              `${ind}    issues.push({ path: [...path, ${keyJson}], code: "missing_key", expected: ${keyJson}${msg === undefined ? "" : ", message: " + JSON.stringify(msg)} });`,
            );
            out.push(`${ind}    ${okVar} = false;`);
          }
          out.push(`${ind}  }`);
          out.push(`${ind}}`);
          continue;
        }

        out.push(applyDefault ? `${ind}{` : `${ind}if (${present}) {`);
        out.push(`${ind}  path.push(${keyJson});`);
        out.push(
          `${ind}  if (!${subFn}(${value}, path, issues${this.subDepthArg(prop.schema, inLazy)})) ${okVar} = false;`,
        );
        out.push(`${ind}  path.pop();`);
        if (isReq) {
          const msg = fieldMessage(prop.schema);
          out.push(`${ind}} else {`);
          out.push(
            `${ind}  issues.push({ path: [...path, ${keyJson}], code: "missing_key", expected: ${keyJson}${msg === undefined ? "" : ", message: " + JSON.stringify(msg)} });`,
          );
          out.push(`${ind}  ${okVar} = false;`);
        }
        out.push(`${ind}}`);
      }
    }
    const ks = this.v("_ks");
    if (node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined) {
      out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
      if (node.minProps !== undefined) {
        out.push(
          `${ind}if (${ks}.length < ${node.minProps}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.minProps} keys"${mf} }); ${okVar} = false; }`,
        );
      }
      if (node.maxProps !== undefined) {
        out.push(
          `${ind}if (${ks}.length > ${node.maxProps}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.maxProps} keys"${mf} }); ${okVar} = false; }`,
        );
      }
      if (node.extraKeys === "reject") {
        const k = this.v("_k");
        if (node.props.length === 0) {
          out.push(
            `${ind}for (let _i = 0; _i < ${ks}.length; _i++) { const ${k} = ${ks}[_i]${this.tsTypes ? "!" : ""}; issues.push({ path: [...path, ${k}], code: "unrecognized_key" }); ${okVar} = false; }`,
          );
        } else {
          const known = JSON.stringify(node.props.map((p) => p.key));
          const set = this.v("_set");
          out.push(`${ind}const ${set} = new Set${this.tsTypes ? "<string>" : ""}(${known});`);
          out.push(
            `${ind}for (let _i = 0; _i < ${ks}.length; _i++) { const ${k} = ${ks}[_i]${this.tsTypes ? "!" : ""}; if (!${set}.has(${k})) { issues.push({ path: [...path, ${k}], code: "unrecognized_key" }); ${okVar} = false; } }`,
          );
        }
      }
    }
    out.push(`${ind}if (!${okVar}) return false;`);
    this.emitObjectBounds(node, objVar, ks, out, ind, true);
  }

  private emitResidualObjectColdSubFn(
    node: ObjectNode,
    skipKey: string,
    mode: "decode" | "encode",
  ): string {
    const key = `${mode}:${this.residualObjectKey(node, skipKey)}`;
    const cached = this.coldResidualCache.get(key);
    if (cached !== undefined) return cached;
    const tag = mode === "decode" ? "coldr" : "coldEncr";
    const id = this.fnName(tag);
    this.coldResidualCache.set(key, id);
    const inDepth = this.hasLazy;
    const bodyLines: string[] = [];
    this.emitObjectBodyCold(node, "v", bodyLines, "  ", mode, inDepth, skipKey);
    const joined = bodyLines.join("\n");
    const vName = /\bv\b/.test(joined) ? "v" : "_v";
    const pName = /\bpath\b/.test(joined) ? "path" : "_path";
    const iName = /\bissues\b/.test(joined) ? "issues" : "_issues";
    const depthParam = inDepth ? ", _depth = 0" : "";
    const params = this.tsTypes
      ? `${vName}: _Obj, ${pName}: (string | number)[], ${iName}: ${ISSUE_TYPE}[]${depthParam}`
      : `${vName}, ${pName}, ${iName}${depthParam}`;
    const ret = this.tsTypes ? ": boolean" : "";
    this.helperFns.push(
      [`function ${id}(${params})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n"),
    );
    return id;
  }

  // At this point all entries and the input size have passed. Converting
  // distinct keys into the same key is the only remaining size failure.
  private emitColdKeyCount(
    node: Extract<IRNode, { kind: "record" | "map" | "set" }>,
    expr: string,
    out: string[],
    ind: string,
    mode: "decode" | "encode",
    inLazy: boolean,
  ): void {
    const min = node.kind === "record" ? node.minProps : node.min;
    const key = node.kind === "set" ? node.item : node.key;
    if (node.kind !== "record" && (min === undefined || min <= 1)) return;
    if (isNodePureIdentity(key, this.analyzed.lazyDefs, mode)) return;
    const fn = mode === "decode" ? this.emitDecSubFn(key) : this.emitEncSubFn(key);
    const converted = `${fn}(k${this.subDepthArg(key, inLazy)})`;
    if (node.kind === "record") {
      const keys = this.v("_keys");
      out.push(`${ind}const ${keys} = Object.keys(${expr});`);
      const size = `new Set(${keys}.map(k => String(${converted}))).size`;
      out.push(
        `${ind}if (!${this.useHelper("checkRecordKeyCount")}(${keys}.length, ${size}, path, issues, ${min}, ${JSON.stringify(node.message)})) return false;`,
      );
      return;
    }
    const mf = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
    out.push(
      `${ind}if (new Set(Array.from(${expr}.keys(), k => ${converted})).size < ${min}) { issues.push({path:[...path], code:"too_small", expected:">= ${min} items"${mf}}); return false; }`,
    );
  }

  private emitColdNode(
    node: IRNode,
    expr: string,
    out: string[],
    ind: string,
    mode: "decode" | "encode",
    inLazy: boolean,
  ): void {
    const desc = this.useHelper("describeType");
    const mf = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
    switch (node.kind) {
      case "string": {
        out.push(
          `${ind}if (typeof ${expr} !== "string") { issues.push({ path: [...path], code: "invalid_type", expected: "string", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        const hasChecks =
          node.min !== undefined ||
          node.max !== undefined ||
          node.startsWith !== undefined ||
          node.endsWith !== undefined ||
          node.includes !== undefined ||
          node.format !== undefined ||
          node.pattern !== undefined;
        if (!hasChecks) return;
        const okVar = this.v("_ok");
        out.push(`${ind}let ${okVar} = true;`);
        if (node.min !== undefined) {
          out.push(
            `${ind}if (${expr}.length < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.min} characters"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.max !== undefined) {
          out.push(
            `${ind}if (${expr}.length > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.max} characters"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.startsWith !== undefined) {
          out.push(
            `${ind}if (!${expr}.startsWith(${JSON.stringify(node.startsWith)})) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(`startsWith(${JSON.stringify(node.startsWith)})`)}${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.endsWith !== undefined) {
          out.push(
            `${ind}if (!${expr}.endsWith(${JSON.stringify(node.endsWith)})) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(`endsWith(${JSON.stringify(node.endsWith)})`)}${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.includes !== undefined) {
          out.push(
            `${ind}if (!${expr}.includes(${JSON.stringify(node.includes)})) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(`includes(${JSON.stringify(node.includes)})`)}${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.format !== undefined) {
          const fmtConds = this.emitFormatCondition(node.format, expr).join(" || ");
          out.push(
            `${ind}if (${fmtConds}) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(node.format)}${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.pattern !== undefined) {
          out.push(
            `${ind}if (!${this.reName(node.pattern)}.test(${expr})) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(node.patternName ?? String(node.pattern))}${mf} }); ${okVar} = false; }`,
          );
        }
        out.push(`${ind}if (!${okVar}) return false;`);
        return;
      }
      case "number": {
        out.push(
          `${ind}if (typeof ${expr} !== "number" || Number.isNaN(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "number", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        const hasChecks =
          node.finite ||
          node.safeInt ||
          node.int ||
          node.min !== undefined ||
          node.max !== undefined ||
          node.exclusiveMin !== undefined ||
          node.exclusiveMax !== undefined ||
          node.multipleOf !== undefined;
        if (!hasChecks) return;
        const okVar = this.v("_ok");
        out.push(`${ind}let ${okVar} = true;`);
        if (node.finite) {
          out.push(
            `${ind}if (!Number.isFinite(${expr})) { issues.push({ path: [...path], code: "invalid_number", expected: "finite"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.safeInt) {
          out.push(
            `${ind}if (!Number.isSafeInteger(${expr})) { issues.push({ path: [...path], code: "invalid_number", expected: "safe_integer"${mf} }); ${okVar} = false; }`,
          );
        } else if (node.int) {
          out.push(
            `${ind}if (!Number.isInteger(${expr})) { issues.push({ path: [...path], code: "invalid_number", expected: "integer"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.min !== undefined) {
          out.push(
            `${ind}if (${expr} < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.min}"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.max !== undefined) {
          out.push(
            `${ind}if (${expr} > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.max}"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.exclusiveMin !== undefined) {
          out.push(
            `${ind}if (${expr} <= ${node.exclusiveMin}) { issues.push({ path: [...path], code: "too_small", expected: "> ${node.exclusiveMin}"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.exclusiveMax !== undefined) {
          out.push(
            `${ind}if (${expr} >= ${node.exclusiveMax}) { issues.push({ path: [...path], code: "too_big", expected: "< ${node.exclusiveMax}"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.multipleOf !== undefined) {
          out.push(
            `${ind}if (!${this.useHelper("checkMultipleOf")}(${expr}, ${node.multipleOf})) { issues.push({ path: [...path], code: "not_multiple_of", expected: "multiple of ${node.multipleOf}"${mf} }); ${okVar} = false; }`,
          );
        }
        out.push(`${ind}if (!${okVar}) return false;`);
        return;
      }
      case "boolean":
        out.push(
          `${ind}if (typeof ${expr} !== "boolean") { issues.push({ path: [...path], code: "invalid_type", expected: "boolean", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      case "bigint": {
        out.push(
          `${ind}if (typeof ${expr} !== "bigint") { issues.push({ path: [...path], code: "invalid_type", expected: "bigint", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        if (node.min !== undefined) {
          out.push(
            `${ind}if (${expr} < ${node.min.toString()}n) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.min.toString()}"${mf} }); return false; }`,
          );
        }
        if (node.max !== undefined) {
          out.push(
            `${ind}if (${expr} > ${node.max.toString()}n) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.max.toString()}"${mf} }); return false; }`,
          );
        }
        return;
      }
      case "date": {
        out.push(
          `${ind}if (!(${expr} instanceof Date) || Number.isNaN(${expr}.getTime())) { issues.push({ path: [...path], code: "invalid_type", expected: "Date", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        if (node.min !== undefined || node.max !== undefined) {
          const msVar = this.v("_ms");
          const okVar = this.v("_ok");
          out.push(`${ind}const ${msVar} = ${expr}.getTime();`);
          out.push(`${ind}let ${okVar} = true;`);
          if (node.min !== undefined) {
            out.push(
              `${ind}if (${msVar} < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ${JSON.stringify(`>= ${new Date(node.min).toISOString()}`)}${mf} }); ${okVar} = false; }`,
            );
          }
          if (node.max !== undefined) {
            out.push(
              `${ind}if (${msVar} > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: ${JSON.stringify(`<= ${new Date(node.max).toISOString()}`)}${mf} }); ${okVar} = false; }`,
            );
          }
          out.push(`${ind}if (!${okVar}) return false;`);
        }
        return;
      }
      case "blob": {
        const ctor = node.file ? "File" : "Blob";
        out.push(
          `${ind}if (typeof ${ctor} !== "function" || !(${expr} instanceof ${ctor})) { issues.push({ path: [...path], code: "invalid_type", expected: ${JSON.stringify(ctor)}, received: ${desc}(${expr})${mf} }); return false; }`,
        );
        if (node.minSize !== undefined || node.maxSize !== undefined || node.mime !== undefined) {
          const okVar = this.v("_ok");
          out.push(`${ind}let ${okVar} = true;`);
          if (node.minSize !== undefined) {
            out.push(
              `${ind}if (${expr}.size < ${node.minSize}) { issues.push({ path: [...path], code: "too_small", expected: ${JSON.stringify(`>= ${node.minSize} bytes`)}${mf} }); ${okVar} = false; }`,
            );
          }
          if (node.maxSize !== undefined) {
            out.push(
              `${ind}if (${expr}.size > ${node.maxSize}) { issues.push({ path: [...path], code: "too_big", expected: ${JSON.stringify(`<= ${node.maxSize} bytes`)}${mf} }); ${okVar} = false; }`,
            );
          }
          if (node.mime !== undefined) {
            const mm = this.useHelper("matchesMime");
            const mimeConst = this.mimeListConst(node.mime);
            out.push(
              `${ind}if (!${mm}(${expr}.type, ${mimeConst})) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(`mime: ${node.mime.join(", ")}`)}${mf} }); ${okVar} = false; }`,
            );
          }
          out.push(`${ind}if (!${okVar}) return false;`);
        }
        return;
      }
      case "uint8array": {
        out.push(
          `${ind}if (!(${expr} instanceof Uint8Array)) { issues.push({ path: [...path], code: "invalid_type", expected: "Uint8Array", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        if (node.min !== undefined || node.max !== undefined) {
          const okVar = this.v("_ok");
          out.push(`${ind}let ${okVar} = true;`);
          if (node.min !== undefined) {
            out.push(
              `${ind}if (${expr}.byteLength < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ${JSON.stringify(`>= ${node.min} bytes`)}${mf} }); ${okVar} = false; }`,
            );
          }
          if (node.max !== undefined) {
            out.push(
              `${ind}if (${expr}.byteLength > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: ${JSON.stringify(`<= ${node.max} bytes`)}${mf} }); ${okVar} = false; }`,
            );
          }
          out.push(`${ind}if (!${okVar}) return false;`);
        }
        return;
      }
      case "symbol":
        out.push(
          `${ind}if (typeof ${expr} !== "symbol") { issues.push({ path: [...path], code: "invalid_type", expected: "symbol", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      case "null":
        out.push(
          `${ind}if (${expr} !== null) { issues.push({ path: [...path], code: "invalid_type", expected: "null", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      case "undefined":
        out.push(
          `${ind}if (${expr} !== undefined) { issues.push({ path: [...path], code: "invalid_type", expected: "undefined", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      case "unknown":
        return;
      case "never":
        out.push(
          `${ind}issues.push({ path: [...path], code: "invalid_type", expected: "never", received: ${desc}(${expr})${mf} }); return false;`,
        );
        return;
      case "literal":
        out.push(
          `${ind}if (${expr} !== ${serializeLiteral(node.value)}) { issues.push({ path: [...path], code: "invalid_literal", expected: ${JSON.stringify(String(node.value))}, received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      case "enum": {
        const conds = node.values.map((val) => `${expr} !== ${serializeLiteral(val)}`);
        out.push(
          `${ind}if (${conds.join(" && ")}) { issues.push({ path: [...path], code: "invalid_enum", expected: ${JSON.stringify(node.values.join(" | "))}, received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      }
      case "optional":
      case "readonly":
        this.emitColdNode(node.inner, expr, out, ind, mode, inLazy);
        return;
      case "catch":
        if (mode === "encode") this.emitColdNode(node.inner, expr, out, ind, mode, inLazy);
        else if (node.isFactory) {
          const dec = this.emitDecSubFn(node.inner);
          out.push(
            `${ind}if (${dec}(${expr}${this.subDepthArg(node.inner, inLazy)}) === _FAIL && !${this.useHelper("runFactory")}(${this.depExpr(node.fallbackValue)}, path, issues).ok) return false;`,
          );
        }
        return;
      case "nullable":
        out.push(`${ind}if (${expr} !== null) {`);
        this.emitColdNode(node.inner, expr, out, `${ind}  `, mode, inLazy);
        out.push(`${ind}}`);
        return;
      case "undefinable":
        out.push(`${ind}if (${expr} !== undefined) {`);
        this.emitColdNode(node.inner, expr, out, `${ind}  `, mode, inLazy);
        out.push(`${ind}}`);
        return;
      case "default":
        if (mode === "encode") {
          this.emitColdNode(node.inner, expr, out, ind, mode, inLazy);
        } else {
          if (node.isFactory)
            out.push(
              `${ind}if (${expr} === undefined && !${this.useHelper("runFactory")}(${this.depExpr(node.defaultValue)}, path, issues).ok) return false;`,
            );
          out.push(`${ind}if (${expr} !== undefined) {`);
          this.emitColdNode(node.inner, expr, out, `${ind}  `, mode, inLazy);
          out.push(`${ind}}`);
        }
        return;
      case "object": {
        out.push(
          `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "object", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        const hasConstraints =
          node.props.length > 0 ||
          node.extraKeys === "reject" ||
          node.minProps !== undefined ||
          node.maxProps !== undefined;
        if (!hasConstraints) return;
        const objVar = this.emitObjCast(expr, out, ind, "_o");
        this.emitObjectBodyCold(node, objVar, out, ind, mode, inLazy);
        return;
      }
      case "array": {
        out.push(
          `${ind}if (!Array.isArray(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "array", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        const okVar = this.v("_ok");
        out.push(`${ind}let ${okVar} = true;`);
        if (node.min !== undefined) {
          out.push(
            `${ind}if (${expr}.length < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.min} items"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.max !== undefined) {
          out.push(
            `${ind}if (${expr}.length > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.max} items"${mf} }); ${okVar} = false; }`,
          );
        }
        const itemFn = this.emitColdSubFn(node.item, mode);
        const iVar = this.v("_i");
        if (this.canFastSkipCold(node.item, mode)) {
          const itVar = this.v("_it");
          let skipExpr = this.emitFastLeafPassExpr(node.item, itVar);
          if (skipExpr === null) {
            const isFn = this.emitIsSubFn(node.item);
            skipExpr = `${isFn}(${itVar}${this.subDepthArg(node.item, inLazy)})`;
          }
          out.push(
            `${ind}for (let ${iVar} = 0; ${iVar} < ${expr}.length; ${iVar}++) { const ${itVar}${this.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}]; if (${skipExpr}) continue; path.push(${iVar}); if (!${itemFn}(${itVar}, path, issues${this.subDepthArg(node.item, inLazy)})) ${okVar} = false; path.pop(); }`,
          );
        } else {
          out.push(
            `${ind}for (let ${iVar} = 0; ${iVar} < ${expr}.length; ${iVar}++) { path.push(${iVar}); if (!${itemFn}(${expr}[${iVar}], path, issues${this.subDepthArg(node.item, inLazy)})) ${okVar} = false; path.pop(); }`,
          );
        }
        if (node.unique) {
          if (isNodePureIdentity(node.item, this.analyzed.lazyDefs, mode)) {
            out.push(
              `${ind}if (${okVar} && !${this.useHelper("hasUniqueItems")}(${expr})) { issues.push({ path: [...path], code: "not_unique"${mf} }); ${okVar} = false; }`,
            );
          } else {
            const subTx =
              mode === "decode" ? this.emitDecSubFn(node.item) : this.emitEncSubFn(node.item);
            const uArr = this.v("_ua");
            const ui = this.v("_ui");
            out.push(`${ind}if (${okVar}) {`);
            out.push(`${ind}  const ${uArr}${this.tsTypes ? ": unknown[]" : ""} = [];`);
            out.push(
              `${ind}  for (let ${ui} = 0; ${ui} < ${expr}.length; ${ui}++) ${uArr}.push(${subTx}(${expr}[${ui}]${this.subDepthArg(node.item, inLazy)}));`,
            );
            out.push(
              `${ind}  if (!${this.useHelper("hasUniqueItems")}(${uArr})) { issues.push({ path: [...path], code: "not_unique"${mf} }); ${okVar} = false; }`,
            );
            out.push(`${ind}}`);
          }
        }
        out.push(`${ind}if (!${okVar}) return false;`);
        return;
      }
      case "tuple": {
        out.push(
          `${ind}if (!Array.isArray(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "array", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        if (node.rest === undefined) {
          out.push(
            `${ind}if (${expr}.length !== ${node.items.length}) { issues.push({ path: [...path], code: ${expr}.length < ${node.items.length} ? "too_small" : "too_big", expected: "= ${node.items.length} items"${mf} }); return false; }`,
          );
        } else {
          out.push(
            `${ind}if (${expr}.length < ${node.items.length}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.items.length} items"${mf} }); return false; }`,
          );
        }
        if (node.items.length === 0 && node.rest === undefined) return;
        const okVar = this.v("_ok");
        out.push(`${ind}let ${okVar} = true;`);
        for (let i = 0; i < node.items.length; i++) {
          const itemFn = this.emitColdSubFn(node.items[i]!, mode);
          out.push(
            `${ind}path.push(${i}); if (!${itemFn}(${expr}[${i}], path, issues${this.subDepthArg(node.items[i]!, inLazy)})) ${okVar} = false; path.pop();`,
          );
        }
        if (node.rest !== undefined) {
          const restFn = this.emitColdSubFn(node.rest, mode);
          const iVar = this.v("_i");
          out.push(
            `${ind}for (let ${iVar} = ${node.items.length}; ${iVar} < ${expr}.length; ${iVar}++) { path.push(${iVar}); if (!${restFn}(${expr}[${iVar}], path, issues${this.subDepthArg(node.rest, inLazy)})) ${okVar} = false; path.pop(); }`,
          );
        }
        out.push(`${ind}if (!${okVar}) return false;`);
        return;
      }
      case "record": {
        out.push(
          `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "object", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        if (node.plainObject) {
          const pVar = this.v("_rp");
          out.push(
            `${ind}const ${pVar}${this.tsTypes ? ": unknown" : ""} = Object.getPrototypeOf(${expr});`,
          );
          out.push(
            `${ind}if (${pVar} !== Object.prototype && ${pVar} !== null) { issues.push({ path: [...path], code: "invalid_type", expected: "object", received: ${desc}(${expr})${mf} }); return false; }`,
          );
        }
        const objVar = this.emitObjCast(expr, out, ind, "_rec");
        const okVar = this.v("_ok");
        const ks = this.v("_ks");
        const k = this.v("_k");
        const kFn = this.emitColdSubFn(node.key, mode);
        const vFn = this.emitColdSubFn(node.value, mode);
        out.push(`${ind}let ${okVar} = true;`);
        out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
        if (node.minProps !== undefined) {
          out.push(
            `${ind}if (${ks}.length < ${node.minProps}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.minProps} keys"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.maxProps !== undefined) {
          out.push(
            `${ind}if (${ks}.length > ${node.maxProps}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.maxProps} keys"${mf} }); ${okVar} = false; }`,
          );
        }
        out.push(
          `${ind}for (let _i = 0; _i < ${ks}.length; _i++) { const ${k} = ${ks}[_i]${this.tsTypes ? "!" : ""}; path.push(${k}); if (!${kFn}(${k}, path, issues${this.subDepthArg(node.key, inLazy)})) ${okVar} = false; if (!${vFn}(${objVar}[${k}], path, issues${this.subDepthArg(node.value, inLazy)})) ${okVar} = false; path.pop(); }`,
        );
        out.push(`${ind}if (!${okVar}) return false;`);
        this.emitColdKeyCount(node, expr, out, ind, mode, inLazy);
        return;
      }
      case "map": {
        out.push(
          `${ind}if (!(${expr} instanceof Map)) { issues.push({ path: [...path], code: "invalid_type", expected: "Map", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        const okVar = this.v("_ok");
        const idx = this.v("_mi");
        const kVar = this.v("_mk");
        const vVar = this.v("_mv");
        const kFn = this.emitColdSubFn(node.key, mode);
        const vFn = this.emitColdSubFn(node.value, mode);
        out.push(`${ind}let ${okVar} = true;`);
        if (node.min !== undefined) {
          out.push(
            `${ind}if (${expr}.size < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.min} items"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.max !== undefined) {
          out.push(
            `${ind}if (${expr}.size > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.max} items"${mf} }); ${okVar} = false; }`,
          );
        }
        out.push(`${ind}let ${idx} = 0;`);
        out.push(
          `${ind}for (const [${kVar}, ${vVar}] of ${expr}.entries()) { path.push(${idx}); if (!${kFn}(${kVar}, path, issues${this.subDepthArg(node.key, inLazy)})) ${okVar} = false; if (!${vFn}(${vVar}, path, issues${this.subDepthArg(node.value, inLazy)})) ${okVar} = false; path.pop(); ${idx}++; }`,
        );
        out.push(`${ind}if (!${okVar}) return false;`);
        this.emitColdKeyCount(node, expr, out, ind, mode, inLazy);
        return;
      }
      case "set": {
        out.push(
          `${ind}if (!(${expr} instanceof Set)) { issues.push({ path: [...path], code: "invalid_type", expected: "Set", received: ${desc}(${expr})${mf} }); return false; }`,
        );
        const okVar = this.v("_ok");
        const idx = this.v("_si");
        const itVar = this.v("_sv");
        const itFn = this.emitColdSubFn(node.item, mode);
        out.push(`${ind}let ${okVar} = true;`);
        if (node.min !== undefined) {
          out.push(
            `${ind}if (${expr}.size < ${node.min}) { issues.push({ path: [...path], code: "too_small", expected: ">= ${node.min} items"${mf} }); ${okVar} = false; }`,
          );
        }
        if (node.max !== undefined) {
          out.push(
            `${ind}if (${expr}.size > ${node.max}) { issues.push({ path: [...path], code: "too_big", expected: "<= ${node.max} items"${mf} }); ${okVar} = false; }`,
          );
        }
        out.push(`${ind}let ${idx} = 0;`);
        out.push(
          `${ind}for (const ${itVar} of ${expr}.values()) { path.push(${idx}); if (!${itFn}(${itVar}, path, issues${this.subDepthArg(node.item, inLazy)})) ${okVar} = false; path.pop(); ${idx}++; }`,
        );
        out.push(`${ind}if (!${okVar}) return false;`);
        this.emitColdKeyCount(node, expr, out, ind, mode, inLazy);
        return;
      }
      case "instanceof": {
        const ctor = this.tsTypes
          ? `(${this.depExpr(node.ctor)} as unknown as abstract new (...a: never[]) => unknown)`
          : this.depExpr(node.ctor);
        out.push(
          `${ind}if (!(${expr} instanceof ${ctor})) { issues.push({ path: [...path], code: "invalid_type", expected: ${JSON.stringify(node.name)}, received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      }
      case "union": {
        const uPlan = synthesizeUnionDispatch(node, mode === "encode" ? "domain" : "wire");
        if (
          uPlan.catchAllIndices.length === 0 &&
          uPlan.byType.size === 1 &&
          uPlan.byType.has("object") &&
          uPlan.objectPlan?.kind === "discriminated"
        ) {
          const disc = uPlan.objectPlan;
          const resolved: { readonly value: LiteralValue; readonly fn: string }[] = [];
          let canRes = true;
          for (const c of disc.cases) {
            const objNode = objectBranch(node.options[c.branchIndex]!);
            if (objNode === undefined) {
              canRes = false;
              break;
            }
            resolved.push({
              value: c.value,
              fn: this.emitResidualObjectColdSubFn(objNode, disc.key, mode),
            });
          }
          if (canRes) {
            const dArg = this.hasLazy && inLazy ? ", _depth" : "";
            const keyJson = JSON.stringify(disc.key);
            const expectedVals = JSON.stringify(disc.cases.map((c) => String(c.value)).join(" | "));
            out.push(
              `${ind}if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) { issues.push({ path: [...path], code: "invalid_union"${mf} }); return false; }`,
            );
            const objVar = this.emitObjCast(expr, out, ind, "_uo");
            out.push(
              `${ind}if (!${this.hasOwn(objVar, keyJson)}) { issues.push({ path: [...path, ${keyJson}], code: "missing_key", expected: ${keyJson}${mf} }); return false; }`,
            );
            const groups = new Map<string, LiteralValue[]>();
            for (const c of resolved) {
              const list = groups.get(c.fn) ?? [];
              list.push(c.value);
              groups.set(c.fn, list);
            }
            out.push(`${ind}switch (${propAccess(objVar, disc.key)}) {`);
            for (const [fn, vals] of groups) {
              for (const val of vals) {
                out.push(`${ind}  case ${serializeLiteral(val)}:`);
              }
              out.push(`${ind}    return ${fn}(${objVar}, path, issues${dArg});`);
            }
            out.push(
              `${ind}  default: issues.push({ path: [...path, ${keyJson}], code: "invalid_enum", expected: ${expectedVals}, received: ${desc}(${propAccess(objVar, disc.key)})${mf} }); return false;`,
            );
            out.push(`${ind}}`);
            return;
          }
        }
        const bestVar = this.v("_best");
        const bestD = this.v("_bd");
        out.push(`${ind}let ${bestVar}${this.tsTypes ? `: ${ISSUE_TYPE}[] | undefined` : ""};`);
        out.push(`${ind}let ${bestD} = -1;`);
        for (const opt of node.options) {
          const subFn = this.emitColdSubFn(opt, mode);
          const bi = this.v("_bi");
          const md = this.v("_md");
          const j = this.v("_j");
          out.push(
            `${ind}{ const ${bi}${this.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = []; if (${subFn}(${expr}, path, ${bi}${this.subDepthArg(opt, inLazy)})) return true; let ${md} = 0; for (let ${j} = 0; ${j} < ${bi}.length; ${j}++) { if (${bi}[${j}]${this.tsTypes ? "!" : ""}.path.length > ${md}) ${md} = ${bi}[${j}]${this.tsTypes ? "!" : ""}.path.length; } if (${bestVar} === undefined || ${md} > ${bestD} || (${md} === ${bestD} && ${bi}.length < ${bestVar}.length)) { ${bestVar} = ${bi}; ${bestD} = ${md}; } }`,
          );
        }
        out.push(
          `${ind}if (${bestVar} !== undefined && ${bestVar}.length > 0 && ${bestD} > path.length) { for(const issue of ${bestVar})issues.push(issue); } else { issues.push({ path: [...path], code: "invalid_union"${mf} }); }`,
        );
        out.push(`${ind}return false;`);
        return;
      }
      case "xor": {
        const mc = this.v("_xc");
        out.push(`${ind}let ${mc} = 0;`);
        for (const opt of node.options) {
          const subFn = this.emitColdSubFn(opt, mode);
          const bi = this.v("_bi");
          out.push(
            `${ind}{ const ${bi}${this.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = []; if (${subFn}(${expr}, path, ${bi}${this.subDepthArg(opt, inLazy)})) ${mc}++; }`,
          );
        }
        out.push(`${ind}if (${mc} === 1) return true;`);
        const xorMsg =
          node.message !== undefined
            ? JSON.stringify(node.message)
            : `${mc} === 0 ? "Input did not match any xor branch" : "Input matched multiple xor branches (expected exactly 1)"`;
        out.push(
          `${ind}issues.push({ path: [...path], code: "invalid_union", message: ${xorMsg} });`,
        );
        out.push(`${ind}return false;`);
        return;
      }
      case "conditional": {
        let condCall: string;
        if (mode === "encode") {
          const condIsFn = this.emitIsSubFn(node.condition);
          condCall = `${condIsFn}(${expr}${this.subDepthArg(node.condition, inLazy)})`;
        } else {
          const condFn = this.emitColdSubFn(node.condition, "decode");
          const ci = this.v("_ci");
          out.push(`${ind}const ${ci}${this.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = [];`);
          condCall = `${condFn}(${expr}, path, ${ci}${this.subDepthArg(node.condition, inLazy)})`;
        }
        if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
          const tFn = this.emitColdSubFn(node.thenBranch, mode);
          const eFn = this.emitColdSubFn(node.elseBranch, mode);
          out.push(`${ind}if (${condCall}) {`);
          out.push(
            `${ind}  if (!${tFn}(${expr}, path, issues${this.subDepthArg(node.thenBranch, inLazy)})) return false;`,
          );
          out.push(`${ind}} else {`);
          out.push(
            `${ind}  if (!${eFn}(${expr}, path, issues${this.subDepthArg(node.elseBranch, inLazy)})) return false;`,
          );
          out.push(`${ind}}`);
        } else if (node.thenBranch !== undefined) {
          const tFn = this.emitColdSubFn(node.thenBranch, mode);
          out.push(`${ind}if (${condCall}) {`);
          out.push(
            `${ind}  if (!${tFn}(${expr}, path, issues${this.subDepthArg(node.thenBranch, inLazy)})) return false;`,
          );
          out.push(`${ind}}`);
        } else if (node.elseBranch !== undefined) {
          const eFn = this.emitColdSubFn(node.elseBranch, mode);
          out.push(`${ind}if (!${condCall}) {`);
          out.push(
            `${ind}  if (!${eFn}(${expr}, path, issues${this.subDepthArg(node.elseBranch, inLazy)})) return false;`,
          );
          out.push(`${ind}}`);
        }
        return;
      }
      case "intersection": {
        const lFn = this.emitColdSubFn(node.left, mode);
        const rFn = this.emitColdSubFn(node.right, mode);
        const okVar = this.v("_ok");
        out.push(`${ind}let ${okVar} = true;`);
        out.push(
          `${ind}if (!${lFn}(${expr}, path, issues${this.subDepthArg(node.left, inLazy)})) ${okVar} = false;`,
        );
        out.push(
          `${ind}if (!${rFn}(${expr}, path, issues${this.subDepthArg(node.right, inLazy)})) ${okVar} = false;`,
        );
        out.push(`${ind}if (!${okVar}) return false;`);
        if (
          !isNodePureIdentity(node.left, this.analyzed.lazyDefs, mode) ||
          !isNodePureIdentity(node.right, this.analyzed.lazyDefs, mode)
        ) {
          const replay = (branch: IRNode) => {
            const fn = mode === "decode" ? this.emitDecSubFn(branch) : this.emitEncSubFn(branch);
            return `${fn}(${expr}${this.subDepthArg(branch, inLazy)})`;
          };
          out.push(
            `${ind}if (!${this.useHelper("mergeIntersect")}(${replay(node.left)}, ${replay(node.right)},path,issues).ok) return false;`,
          );
        }
        return;
      }
      case "refine": {
        const innerFn = this.emitColdSubFn(node.inner, mode);
        const innerArg = this.subDepthArg(node.inner, inLazy);
        const extraSegs =
          node.check.path !== undefined && node.check.path.length > 0
            ? `, ${node.check.path.map((seg) => JSON.stringify(seg)).join(", ")}`
            : "";
        const issuePathExpr = `[...path${extraSegs}]`;
        const msgLit =
          node.check.message === undefined
            ? ""
            : `, message: ${JSON.stringify(node.check.message)}`;
        out.push(`${ind}if (!${innerFn}(${expr}, path, issues${innerArg})) return false;`);
        let checked = expr;
        if (mode === "decode" && !isNodePureIdentity(node.inner, this.analyzed.lazyDefs)) {
          checked = this.v("_rv");
          out.push(
            `${ind}const ${checked} = ${this.emitDecSubFn(node.inner)}(${expr}${innerArg});`,
          );
        }
        out.push(
          `${ind}if (!${this.useHelper("testPredicate")}(${this.depExpr(node.check.fn)}, ${checked}${this.budgetArg(node, inLazy)})) { issues.push({ path: ${issuePathExpr}, code: "custom"${msgLit} }); return false; }`,
        );
        return;
      }
      case "codec": {
        if (mode === "decode") {
          const domFn = this.emitColdSubFn(node.domain, "decode");
          if (node.builtin === "jsonString") {
            out.push(
              `${ind}if (typeof ${expr} !== "string") { issues.push({ path: [...path], code: "custom", expected: "jsonString", received: ${desc}(${expr})${mf} }); return false; }`,
            );
            const decVar = this.v("_cd");
            out.push(`${ind}let ${decVar}${this.tsTypes ? ": unknown" : ""};`);
            out.push(
              `${ind}try { ${decVar} = JSON.parse(${expr}); } catch { issues.push({ path: [...path], code: "custom", expected: "jsonString", received: ${desc}(${expr})${mf} }); return false; }`,
            );
            out.push(
              `${ind}if (!${domFn}(${decVar}, path, issues${this.subDepthArg(node.domain, inLazy)})) return false;`,
            );
            return;
          }
          if (node.builtin !== undefined) {
            const wirePred = this.emitBuiltinCodecWireCheck(node.builtin, expr);
            let wireVal = expr;
            if (wirePred !== null) {
              out.push(
                `${ind}if (!${wirePred}) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(node.name)}, received: ${desc}(${expr})${mf} }); return false; }`,
              );
            } else {
              const wireFn = this.emitColdSubFn(node.wire, "decode");
              out.push(
                `${ind}if (!${wireFn}(${expr}, path, issues${this.subDepthArg(node.wire, inLazy)})) return false;`,
              );
              if (!isNodePureIdentity(node.wire, this.analyzed.lazyDefs, "decode")) {
                const wDecFn = this.emitDecSubFn(node.wire);
                wireVal = this.v("_wv");
                out.push(
                  `${ind}const ${wireVal} = ${wDecFn}(${expr}${this.subDepthArg(node.wire, inLazy)});`,
                );
                out.push(`${ind}if (${wireVal} === _FAIL) return false;`);
              }
            }
            const decVar = this.v("_cd");
            out.push(
              `${ind}const ${decVar}${this.tsTypes ? ": unknown" : ""} = ${this.emitBuiltinCodecDecodeExpr(node.builtin, wireVal, wirePred === null)};`,
            );
            out.push(
              `${ind}if (!${domFn}(${decVar}, path, issues${this.subDepthArg(node.domain, inLazy)})) return false;`,
            );
            return;
          }
          const wireFn = this.emitColdSubFn(node.wire, "decode");
          const decVar = this.v("_cd");
          out.push(
            `${ind}if (!${wireFn}(${expr}, path, issues${this.subDepthArg(node.wire, inLazy)})) return false;`,
          );
          let wireVal = expr;
          if (!isNodePureIdentity(node.wire, this.analyzed.lazyDefs, "decode")) {
            const wDecFn = this.emitDecSubFn(node.wire);
            wireVal = this.v("_wv");
            out.push(
              `${ind}const ${wireVal} = ${wDecFn}(${expr}${this.subDepthArg(node.wire, inLazy)});`,
            );
            out.push(`${ind}if (${wireVal} === _FAIL) return false;`);
          }
          out.push(`${ind}let ${decVar}${this.tsTypes ? ": unknown" : ""};`);
          out.push(
            `${ind}try { ${decVar} = ${this.depExpr(node.decode)}.call(undefined, ${wireVal}); } catch (e) { issues.push({ path: [...path], code: "custom", message: e instanceof Error ? e.message : ${JSON.stringify(`codec ${node.name} decode failed`)} }); return false; }`,
          );
          out.push(
            `${ind}if (!${domFn}(${decVar}, path, issues${this.subDepthArg(node.domain, inLazy)})) return false;`,
          );
        } else {
          const domFn = this.emitColdSubFn(node.domain, "encode");
          const encVar = this.v("_ce");
          out.push(
            `${ind}if (!${domFn}(${expr}, path, issues${this.subDepthArg(node.domain, inLazy)})) return false;`,
          );
          let domVal = expr;
          if (!isNodePureIdentity(node.domain, this.analyzed.lazyDefs, "encode")) {
            const dEncFn = this.emitEncSubFn(node.domain);
            domVal = this.v("_dv");
            out.push(
              `${ind}const ${domVal} = ${dEncFn}(${expr}${this.subDepthArg(node.domain, inLazy)});`,
            );
            out.push(`${ind}if (${domVal} === _FAIL) return false;`);
          }
          if (node.builtin !== undefined) {
            this.emitBuiltinEncode(node.builtin, domVal, encVar, out, ind, true);
            if (node.builtin === "jsonString") {
              out.push(
                `${ind}if (typeof ${encVar} !== "string") { issues.push({ path: [...path], code: "custom", expected: "jsonString", received: ${desc}(${encVar})${mf} }); return false; }`,
              );
              return;
            }
            const wirePred = this.emitBuiltinCodecWireCheck(node.builtin, encVar);
            if (wirePred !== null) {
              out.push(
                `${ind}if (!${wirePred}) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(node.name)}, received: ${desc}(${encVar})${mf} }); return false; }`,
              );
            } else {
              const wireFn = this.emitColdSubFn(node.wire, "encode");
              out.push(
                `${ind}if (!${wireFn}(${encVar}, path, issues${this.subDepthArg(node.wire, inLazy)})) return false;`,
              );
            }
            return;
          }
          const wireFn = this.emitColdSubFn(node.wire, "encode");
          out.push(`${ind}let ${encVar}${this.tsTypes ? ": unknown" : ""};`);
          out.push(
            `${ind}try { ${encVar} = ${this.depExpr(node.encode)}.call(undefined, ${domVal}); } catch (e) { issues.push({ path: [...path], code: "custom", message: e instanceof Error ? e.message : ${JSON.stringify(`codec ${node.name} encode failed`)} }); return false; }`,
          );
          out.push(
            `${ind}if (!${wireFn}(${encVar}, path, issues${this.subDepthArg(node.wire, inLazy)})) return false;`,
          );
        }
        return;
      }
      case "transform": {
        if (mode === "encode") {
          out.push(
            `${ind}issues.push({ path: [...path], code: "not_encodable", message: ${JSON.stringify(`One-way transform '${node.name}' cannot be encoded`)} }); return false;`,
          );
        } else {
          const innerFn = this.emitColdSubFn(node.inner, "decode");
          out.push(
            `${ind}if (!${innerFn}(${expr}, path, issues${this.subDepthArg(node.inner, inLazy)})) return false;`,
          );
          if (node.builtin !== undefined) return;
          let inVal = expr;
          if (!isNodePureIdentity(node.inner, this.analyzed.lazyDefs, "decode")) {
            const decInnerFn = this.emitDecSubFn(node.inner);
            inVal = this.v("_tv");
            out.push(
              `${ind}const ${inVal} = ${decInnerFn}(${expr}${this.subDepthArg(node.inner, inLazy)});`,
            );
            out.push(`${ind}if (${inVal} === _FAIL) return false;`);
          }
          const tr = this.v("_tr");
          out.push(`${ind}let ${tr}${this.tsTypes ? ": unknown" : ""};`);
          out.push(
            `${ind}try { ${tr}=${this.depExpr(node.fn)}.call(undefined, ${inVal}); } catch (e) { issues.push({ path: [...path], code: "custom", message: e instanceof Error ? e.message : ${JSON.stringify(`transform ${node.name} failed`)} }); return false; }`,
          );
          const output = this.emitColdSubFn(node.output, "decode");
          out.push(
            `${ind}if (!${output}(${tr},path,issues${this.subDepthArg(node.output, inLazy)})) return false;`,
          );
        }
        return;
      }
      case "lazy": {
        const tag = mode === "decode" ? "cold" : "coldEnc";
        const fn = this.lazyHelper(node.id, tag);
        out.push(`${ind}if (!${fn}(${expr}, path, issues${this.depthArg(inLazy)})) return false;`);
        return;
      }
      case "custom": {
        out.push(
          `${ind}if (!${this.useHelper("testPredicate")}(${this.depExpr(node.predicate)}, ${expr})) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(node.name)}, received: ${desc}(${expr})${mf} }); return false; }`,
        );
        return;
      }
    }
  }

  // ==========================================================================
  // 4. Emit bidirectional `encode(v)` -> Wire | _FAIL
  // ==========================================================================
  emitEncFn(fnId: string, node: IRNode, isLazyDef = false, isSubFn = false): string {
    this.usesFailSentinel = true;
    const inDepth = isLazyDef || (isSubFn && this.hasLazy);
    const bodyLines: string[] = [];
    if (isLazyDef) {
      bodyLines.push(`  if (_depth > ${this.maxDepth}) return _FAIL;`);
    }
    const outExpr = this.emitEncodeNode(node, "v", bodyLines, "  ", inDepth, true);
    bodyLines.push(`  return ${outExpr};`);
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? "v: unknown" : "v"}${depthParam}`;
    const ret = this.tsTypes ? ": unknown" : "";
    return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "}"].join("\n");
  }

  private emitEncSubFn(node: IRNode): string {
    if (node.kind === "lazy") return this.lazyHelper(node.id, "enc");
    const key = this.nodeKey(node);
    const cached = this.encSubCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName("enc");
    this.encSubCache.set(key, id);
    this.helperFns.push(this.emitEncFn(id, node, false, true));
    return id;
  }

  private emitEncodeNode(
    node: IRNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    isTopOfFn = false,
  ): string {
    if (this.shouldOutline(node, isTopOfFn)) {
      const fn = this.emitEncSubFn(node);
      const ev = this.v("_se");
      out.push(`${ind}const ${ev} = ${fn}(${expr}${this.subDepthArg(node, inLazy)});`);
      out.push(`${ind}if (${ev} === _FAIL) return _FAIL;`);
      return ev;
    }
    if (
      node.kind !== "object" &&
      node.kind !== "array" &&
      node.kind !== "tuple" &&
      node.kind !== "record" &&
      node.kind !== "map" &&
      node.kind !== "set" &&
      node.kind !== "union" &&
      node.kind !== "xor" &&
      node.kind !== "conditional" &&
      node.kind !== "intersection" &&
      node.kind !== "codec" &&
      node.kind !== "transform" &&
      node.kind !== "lazy" &&
      isNodePureIdentity(node, this.analyzed.lazyDefs, "encode")
    ) {
      this.emitIsCheck(node, expr, out, ind, inLazy, false, "return _FAIL;");
      return expr;
    }

    switch (node.kind) {
      case "optional":
      case "default":
      case "catch":
      case "readonly":
        return this.emitEncodeNode(node.inner, expr, out, ind, inLazy);
      case "nullable": {
        const res = this.v("_nl");
        out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = null;`);
        out.push(`${ind}if (${expr} !== null) {`);
        const innerRes = this.emitEncodeNode(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${innerRes};`);
        out.push(`${ind}}`);
        return res;
      }
      case "undefinable": {
        const res = this.v("_ud");
        out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = undefined;`);
        out.push(`${ind}if (${expr} !== undefined) {`);
        const innerRes = this.emitEncodeNode(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${innerRes};`);
        out.push(`${ind}}`);
        return res;
      }
      case "object":
        out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) return _FAIL;`);
        return this.emitObjectBody(
          node,
          this.emitObjCast(expr, out, ind, "_o"),
          out,
          ind,
          inLazy,
          "encode",
          undefined,
          true,
        );
      case "array":
      case "tuple":
      case "map":
      case "record":
      case "set":
        return this.emitCollection(node, expr, out, ind, inLazy, "encode");
      case "union": {
        const resVar = this.v("_ur");
        out.push(`${ind}let ${resVar}${this.tsTypes ? ": unknown" : ""} = _FAIL;`);
        for (const opt of node.options) {
          const fn = this.emitEncSubFn(opt);
          out.push(
            `${ind}if (${resVar} === _FAIL) ${resVar} = ${fn}(${expr}${this.subDepthArg(opt, inLazy)});`,
          );
        }
        out.push(`${ind}if (${resVar} === _FAIL) return _FAIL;`);
        return resVar;
      }
      case "xor": {
        const mc = this.v("_xc");
        const win = this.v("_xw");
        out.push(`${ind}let ${mc} = 0;`);
        out.push(`${ind}let ${win}${this.tsTypes ? ": unknown" : ""} = _FAIL;`);
        for (const opt of node.options) {
          const fn = this.emitEncSubFn(opt);
          const br = this.v("_xb");
          out.push(`${ind}const ${br} = ${fn}(${expr}${this.subDepthArg(opt, inLazy)});`);
          out.push(`${ind}if (${br} !== _FAIL) { if (++${mc} > 1) return _FAIL; ${win} = ${br}; }`);
        }
        out.push(`${ind}if (${mc} !== 1) return _FAIL;`);
        return win;
      }
      case "conditional": {
        const condFn = this.emitIsSubFn(node.condition);
        const condCall = `${condFn}(${expr}${this.subDepthArg(node.condition, inLazy)})`;
        const res = this.v("_cf");
        if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
          out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}if (${condCall}) {`);
          const tr = this.emitEncodeNode(node.thenBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${tr};`);
          out.push(`${ind}} else {`);
          const er = this.emitEncodeNode(node.elseBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${er};`);
          out.push(`${ind}}`);
        } else if (node.thenBranch !== undefined) {
          out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = ${expr};`);
          out.push(`${ind}if (${condCall}) {`);
          const tr = this.emitEncodeNode(node.thenBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${tr};`);
          out.push(`${ind}}`);
        } else if (node.elseBranch !== undefined) {
          out.push(`${ind}let ${res}${this.tsTypes ? ": unknown" : ""} = ${expr};`);
          out.push(`${ind}if (!${condCall}) {`);
          const er = this.emitEncodeNode(node.elseBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${res} = ${er};`);
          out.push(`${ind}}`);
        } else {
          out.push(`${ind}const ${res}${this.tsTypes ? ": unknown" : ""} = ${expr};`);
        }
        return res;
      }
      case "intersection": {
        const el = this.emitEncodeNode(node.left, expr, out, ind, inLazy);
        let rExpr = expr;
        if (this.tsTypes) {
          rExpr = this.v("_ir");
          out.push(`${ind}const ${rExpr}: unknown = ${expr};`);
        }
        const er = this.emitEncodeNode(node.right, rExpr, out, ind, inLazy);
        const mVar = this.v("_ix");
        out.push(`${ind}const ${mVar} = ${this.useHelper("mergeIntersect")}(${el}, ${er});`);
        out.push(`${ind}if (!${mVar}.ok) return _FAIL;`);
        return `${mVar}.value`;
      }
      case "refine": {
        const innerRes = this.emitEncodeNode(node.inner, expr, out, ind, inLazy);
        out.push(
          `${ind}try { if (!${this.depExpr(node.check.fn)}.call(undefined, ${expr}${this.budgetArg(node, inLazy)})) return _FAIL; } catch { return _FAIL; }`,
        );
        return innerRes;
      }
      case "codec": {
        const domRes = this.emitEncodeNode(node.domain, expr, out, ind, inLazy);
        if (node.builtin !== undefined) {
          const encVar = this.v("_ce");
          this.emitBuiltinEncode(node.builtin, domRes, encVar, out, ind, false);
          if (node.builtin === "jsonString") {
            out.push(`${ind}if (typeof ${encVar} !== "string") return _FAIL;`);
            return encVar;
          }
          const wirePred = this.emitBuiltinCodecWireCheck(node.builtin, encVar);
          if (wirePred !== null) {
            out.push(`${ind}if (!${wirePred}) return _FAIL;`);
            return encVar;
          }
          return this.emitEncodeNode(node.wire, encVar, out, ind, inLazy);
        }
        const encVar = this.v("_ce");
        out.push(`${ind}let ${encVar}${this.tsTypes ? ": unknown" : ""};`);
        out.push(
          `${ind}try { ${encVar} = ${this.depExpr(node.encode)}.call(undefined, ${domRes}); } catch { return _FAIL; }`,
        );
        return this.emitEncodeNode(node.wire, encVar, out, ind, inLazy);
      }
      case "transform": {
        out.push(`${ind}return _FAIL;`);
        return "_FAIL";
      }
      case "lazy": {
        const lv = this.v("_lz");
        const fn = this.lazyHelper(node.id, "enc");
        out.push(`${ind}const ${lv} = ${fn}(${expr}${this.depthArg(inLazy)});`);
        out.push(`${ind}if (${lv} === _FAIL) return _FAIL;`);
        return lv;
      }
      default:
        return expr;
    }
  }

  // ==========================================================================
  // 5. Emit branchless escape-free AOT `stringify(v)`
  // ==========================================================================
  emitStringifyFn(fnId: string, node: IRNode, isLazyDef = false, isSubFn = false): string {
    const inDepth = isLazyDef || (isSubFn && this.hasLazy);
    const bodyLines: string[] = [];
    if (isLazyDef) {
      bodyLines.push(
        `  if (_depth > ${this.maxDepth}) throw new RangeError("Max stringify depth (${this.maxDepth}) exceeded");`,
      );
    }
    const outExpr = this.emitStringifyExpr(node, "v", bodyLines, "  ", inDepth, true);
    bodyLines.push(`  return ${outExpr};`);
    const usesV = bodyLines.some((l) => /\bv\b/.test(l));
    const paramName = usesV ? "v" : "_v";
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? `${paramName}: unknown` : paramName}${depthParam}`;
    const ret = this.tsTypes ? ": string" : "";
    return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "}"].join("\n");
  }

  private emitResidualObjectStrSubFn(
    node: ObjectNode,
    discKey: string,
    discKind: "str_safe" | "str_esc" | "num" | "bool",
  ): string {
    const key = `${discKind}:${this.residualObjectKey(node, discKey)}`;
    const cached = this.strResidualCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName("strr");
    this.strResidualCache.set(key, id);
    const inDepth = this.hasLazy;
    const bodyLines: string[] = [];
    // Construct a synthetic node replacing discKey's literal with a generic escape-safe/type-equivalent node
    const synthDiscSchema: IRNode =
      discKind === "str_safe"
        ? { kind: "string", format: "ascii-id" }
        : discKind === "str_esc"
          ? { kind: "string" }
          : discKind === "num"
            ? { kind: "number", int: false, safeInt: false, finite: true }
            : { kind: "boolean" };
    const synthNode: ObjectNode = {
      ...node,
      props: node.props.map((p) => (p.key === discKey ? { ...p, schema: synthDiscSchema } : p)),
    };
    const strExpr = this.emitStringifyExpr(synthNode, "v", bodyLines, "  ", inDepth, true, true);
    bodyLines.push(`  return ${strExpr};`);
    const depthParam = inDepth ? ", _depth = 0" : "";
    const param = `${this.tsTypes ? "v: _Obj" : "v"}${depthParam}`;
    const ret = this.tsTypes ? ": string" : "";
    this.helperFns.push([`function ${id}(${param})${ret} {`, ...bodyLines, "}"].join("\n"));
    return id;
  }

  private emitStringifySubFn(node: IRNode): string {
    if (node.kind === "lazy") return this.lazyHelper(node.id, "str");
    const key = this.nodeKey(node);
    const cached = this.strSubCache.get(key);
    if (cached !== undefined) return cached;
    const id = this.fnName("str");
    this.strSubCache.set(key, id);
    this.helperFns.push(this.emitStringifyFn(id, node, false, true));
    return id;
  }

  private emitStringifyExpr(
    node: IRNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    isTopOfFn = false,
    exprIsObj = false,
  ): string {
    if (this.shouldOutline(node, isTopOfFn)) {
      const fn = this.emitStringifySubFn(node);
      return `${fn}(${expr}${this.subDepthArg(node, inLazy)})`;
    }
    switch (node.kind) {
      case "string": {
        const strExpr = this.tsTypes ? `(${expr} as string)` : expr;
        if (isNodeStringEscapeFree(node)) {
          return `'"' + ${strExpr} + '"'`;
        }
        return `${this.useHelper("escStr")}(${strExpr})`;
      }
      case "number": {
        // ECMA-262 guarantees `"" + (-0) === "0"` — zero ternary branching needed for finite numbers!
        const numExpr = this.tsTypes ? `(${expr} as number)` : expr;
        if (node.finite) {
          return `("" + ${numExpr})`;
        }
        const nVar = this.v("_n");
        out.push(`${ind}const ${nVar} = ${numExpr};`);
        return `(Number.isFinite(${nVar}) ? "" + ${nVar} : "null")`;
      }
      case "boolean":
        return `(${expr} ? "true" : "false")`;
      case "null":
      case "undefined":
        return '"null"';
      case "bigint":
        out.push(
          `${ind}throw new TypeError("Cannot JSON-stringify bare bigint without a codec (use bigintString)");`,
        );
        return '""';
      case "date":
        return `'"' + (${this.tsTypes ? `(${expr} as Date)` : expr}).toISOString() + '"'`;
      case "blob":
        out.push(`${ind}throw new TypeError("Cannot JSON-stringify File/Blob without a codec");`);
        return '""';
      case "uint8array":
        out.push(
          `${ind}throw new TypeError("Cannot JSON-stringify bare Uint8Array without a codec");`,
        );
        return '""';
      case "symbol":
        return '"null"';
      case "unknown":
      case "custom":
      case "map":
      case "set":
      case "instanceof":
        return `(JSON.stringify(${expr}) ?? "null")`;
      case "transform":
        return this.emitStringifyExpr(node.output, expr, out, ind, inLazy);
      case "intersection": {
        if (isEncodableNode(node)) {
          const encFn = this.emitEncSubFn(node);
          const ev = this.v("_si");
          out.push(`${ind}const ${ev} = ${encFn}(${expr}${this.subDepthArg(node, inLazy)});`);
          out.push(
            `${ind}if (${ev} === _FAIL) throw new TypeError("Invalid intersection encoding");`,
          );
          return `(JSON.stringify(${ev}) ?? "null")`;
        }
        return `(JSON.stringify(${expr}) ?? "null")`;
      }
      case "never":
        out.push(`${ind}throw new TypeError("Cannot stringify never");`);
        return '""';
      case "literal": {
        if (typeof node.value === "bigint") {
          out.push(`${ind}throw new TypeError("Cannot JSON-stringify bigint literal");`);
          return '""';
        }
        return JSON.stringify(JSON.stringify(node.value));
      }
      case "enum": {
        if (node.values.some((v) => typeof v === "number" && !Number.isFinite(v))) {
          return `JSON.stringify(${expr})`;
        }
        const allStrings = node.values.every((v) => typeof v === "string");
        const allNumbers = node.values.every((v) => typeof v === "number");
        if (allStrings) {
          const sExpr = this.tsTypes ? `(${expr} as string)` : expr;
          return isNodeStringEscapeFree(node)
            ? `'"' + ${sExpr} + '"'`
            : `${this.useHelper("escStr")}(${sExpr})`;
        }
        if (allNumbers) return `("" + ${this.tsTypes ? `(${expr} as number)` : expr})`;
        return `(typeof ${expr} === "string" ? ${isNodeStringEscapeFree(node) ? `'"' + ${expr} + '"'` : `${this.useHelper("escStr")}(${expr})`} : "" + ${this.tsTypes ? `(${expr} as number)` : expr})`;
      }
      case "default":
      case "catch":
        // The inner regex never examined the fallback. Dropping the wrapper
        // must not turn a string supplied by a factory into raw JSON.
        if (isNodeStringEscapeFree(node.inner) && !isNodeStringEscapeFree(node)) {
          return `JSON.stringify(${expr})`;
        }
        return this.emitStringifyExpr(node.inner, expr, out, ind, inLazy);
      case "optional":
      case "readonly":
      case "refine":
        return this.emitStringifyExpr(node.inner, expr, out, ind, inLazy);
      case "nullable": {
        const res = this.v("_sn");
        out.push(`${ind}let ${res} = "null";`);
        out.push(`${ind}if (${expr} !== null) {`);
        const inner = this.emitStringifyExpr(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${inner};`);
        out.push(`${ind}}`);
        return res;
      }
      case "undefinable": {
        const res = this.v("_su");
        out.push(`${ind}let ${res} = "null";`);
        out.push(`${ind}if (${expr} !== undefined) {`);
        const inner = this.emitStringifyExpr(node.inner, expr, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${res} = ${inner};`);
        out.push(`${ind}}`);
        return res;
      }
      case "object": {
        const objVar = exprIsObj ? expr : this.emitObjCast(expr, out, ind, "_so");

        const isFixedReq = (p: ObjectNode["props"][number]) =>
          (!p.optional || hasPropertyDefault(p.schema)) && !canAcceptUndefined(p.schema, "domain");
        let fixedPrefix = 0;
        if (node.extraKeys !== "passthrough") {
          while (fixedPrefix < node.props.length && isFixedReq(node.props[fixedPrefix]!)) {
            fixedPrefix++;
          }
        }

        const emitCoalescedProps = (count: number, closeBrace: boolean): string => {
          const tokens: ({ lit: string } | { expr: string })[] = [];
          for (let i = 0; i < count; i++) {
            const p = node.props[i]!;
            const prefix = `${i === 0 ? "{" : ","}${JSON.stringify(p.key)}:`;
            const access = propAccess(objVar, p.key);
            if (p.schema.kind === "string" && isNodeStringEscapeFree(p.schema)) {
              tokens.push({ lit: `${prefix}"` });
              tokens.push({ expr: this.tsTypes ? `(${access} as string)` : access });
              tokens.push({ lit: '"' });
            } else if (
              p.schema.kind === "enum" &&
              p.schema.values.every((v) => typeof v === "string") &&
              isNodeStringEscapeFree(p.schema)
            ) {
              tokens.push({ lit: `${prefix}"` });
              tokens.push({ expr: this.tsTypes ? `(${access} as string)` : access });
              tokens.push({ lit: '"' });
            } else if (p.schema.kind === "number" && p.schema.finite) {
              tokens.push({ lit: prefix });
              tokens.push({ expr: this.tsTypes ? `(${access} as number)` : access });
            } else if (p.schema.kind === "boolean") {
              tokens.push({ lit: prefix });
              tokens.push({ expr: `(${access} ? "true" : "false")` });
            } else {
              const pv = this.v("_sp");
              out.push(`${ind}const ${pv} = ${access};`);
              const valExpr = this.emitStringifyExpr(p.schema, pv, out, ind, inLazy);
              tokens.push({ lit: prefix });
              tokens.push({ expr: valExpr });
            }
          }
          if (closeBrace) tokens.push({ lit: "}" });
          const merged: string[] = [];
          let litBuf = "";
          for (const tok of tokens) {
            if ("lit" in tok) {
              litBuf += tok.lit;
            } else {
              if (litBuf.length > 0) {
                merged.push(JSON.stringify(litBuf));
                litBuf = "";
              }
              merged.push(tok.expr);
            }
          }
          if (litBuf.length > 0) merged.push(JSON.stringify(litBuf));
          return merged.join(" + ");
        };

        if (node.extraKeys !== "passthrough" && fixedPrefix === node.props.length) {
          if (node.props.length === 0) return '"{}"';
          return emitCoalescedProps(node.props.length, true);
        }

        if (node.extraKeys !== "passthrough" && fixedPrefix > 0) {
          const sVar = this.v("_s");
          out.push(`${ind}let ${sVar} = ${emitCoalescedProps(fixedPrefix, false)};`);
          for (let pi = fixedPrefix; pi < node.props.length; pi++) {
            const p = node.props[pi]!;
            const pv = this.v("_sp");
            const keyJson = JSON.stringify(p.key);
            const keyPrefix = JSON.stringify(`,${JSON.stringify(p.key)}:`);
            if (isSafePlainKey(p.key) && !canAcceptUndefined(p.schema, "domain")) {
              out.push(`${ind}const ${pv} = ${propAccess(objVar, p.key)};`);
              out.push(
                `${ind}if (${pv} !== undefined && (Object.getPrototypeOf(${objVar}) === Object.prototype || ${this.hasOwn(objVar, keyJson)})) {`,
              );
              const valExpr = this.emitStringifyExpr(p.schema, pv, out, `${ind}  `, inLazy);
              out.push(`${ind}  ${sVar} += ${keyPrefix} + ${valExpr};`);
              out.push(`${ind}}`);
            } else {
              out.push(`${ind}if (${this.hasOwn(objVar, keyJson)}) {`);
              out.push(`${ind}  const ${pv} = ${propAccess(objVar, p.key)};`);
              out.push(`${ind}  if (${pv} !== undefined) {`);
              const valExpr = this.emitStringifyExpr(p.schema, pv, out, `${ind}    `, inLazy);
              out.push(`${ind}    ${sVar} += ${keyPrefix} + ${valExpr};`);
              out.push(`${ind}  }`);
              out.push(`${ind}}`);
            }
          }
          return `${sVar} + "}"`;
        }

        const sVar = this.v("_s");
        const sepVar = this.v("_sep");
        out.push(`${ind}let ${sVar} = "{";`);
        out.push(`${ind}let ${sepVar} = "";`);
        for (let pi = 0; pi < node.props.length; pi++) {
          const p = node.props[pi]!;
          const isLast = pi === node.props.length - 1 && node.extraKeys !== "passthrough";
          const pv = this.v("_sp");
          const keyJson = JSON.stringify(p.key);
          const keyPrefix = JSON.stringify(`${JSON.stringify(p.key)}:`);
          const hasExpr = this.hasOwn(objVar, keyJson);
          out.push(`${ind}if (${hasExpr}) {`);
          out.push(`${ind}  const ${pv} = ${propAccess(objVar, p.key)};`);
          out.push(`${ind}  if (${pv} !== undefined) {`);
          const valExpr = this.emitStringifyExpr(p.schema, pv, out, `${ind}    `, inLazy);
          out.push(`${ind}    ${sVar} += ${sepVar} + ${keyPrefix} + ${valExpr};`);
          if (!isLast) out.push(`${ind}    ${sepVar} = ",";`);
          out.push(`${ind}  }`);
          out.push(`${ind}}`);
        }
        if (node.extraKeys === "passthrough") {
          const known = JSON.stringify(node.props.map((p) => p.key));
          const set = this.v("_kset");
          const ks = this.v("_ks");
          const k = this.v("_k");
          const kv = this.v("_kv");
          out.push(`${ind}const ${set} = new Set${this.tsTypes ? "<string>" : ""}(${known});`);
          out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
          out.push(`${ind}for (let _i = 0; _i < ${ks}.length; _i++) {`);
          out.push(`${ind}  const ${k} = ${ks}[_i]${this.tsTypes ? "!" : ""};`);
          out.push(`${ind}  if (${set}.has(${k})) continue;`);
          out.push(`${ind}  const ${kv} = ${objVar}[${k}];`);
          out.push(`${ind}  if (${kv} === undefined) continue;`);
          out.push(
            `${ind}  ${sVar} += ${sepVar} + ${this.useHelper("escStr")}(${k}) + ":" + (JSON.stringify(${kv}) ?? "null");`,
          );
          out.push(`${ind}  ${sepVar} = ",";`);
          out.push(`${ind}}`);
        }
        return `${sVar} + "}"`;
      }
      case "array": {
        const arrVar = this.tsTypes ? this.v("_sa") : expr;
        if (this.tsTypes) out.push(`${ind}const ${arrVar} = ${expr} as readonly unknown[];`);
        const lenVar = this.v("_len");
        const sVar = this.v("_s");
        const iVar = this.v("_i");
        out.push(`${ind}const ${lenVar} = ${arrVar}.length;`);
        // JSC serializes arrays of uniform primitive rows very efficiently.
        // Always project fresh rows so undeclared fields and input toJSON
        // hooks cannot affect the response. Keep other shapes on the general path.
        const row = node.item;
        if (
          this.targetEngine === "bun" &&
          row.kind === "object" &&
          row.extraKeys !== "passthrough" &&
          row.props.every(
            (p) =>
              !p.optional &&
              !/^\d+$/.test(p.key) &&
              ["string", "number", "boolean", "enum", "null"].includes(p.schema.kind),
          )
        ) {
          const temp = this.v("_row");
          const props = row.props.map((p) => `${objLiteralKey(p.key)}:${propAccess(temp, p.key)}`);
          out.push(`${ind}const ${sVar}=new Array${this.tsTypes ? "<unknown>" : ""}(${lenVar});`);
          out.push(`${ind}for(let ${iVar}=0;${iVar}<${lenVar};${iVar}++){`);
          out.push(`${ind}  const ${temp}=${arrVar}[${iVar}]${this.tsTypes ? " as _Obj" : ""};`);
          out.push(`${ind}  ${sVar}[${iVar}]={${props.join(",")}};`);
          out.push(`${ind}}`);
          return `JSON.stringify(${sVar})`;
        }
        // One item body per level. Duplicating it for the first item
        // made source size exponential for nested arrays.
        const itVal = this.v("_it");
        out.push(`${ind}let ${sVar} = "[";`);
        out.push(`${ind}for (let ${iVar}=0; ${iVar}<${lenVar}; ${iVar}++) {`);
        out.push(`${ind}  const ${itVal}=${arrVar}[${iVar}];`);
        const itStr = this.emitStringifyExpr(node.item, itVal, out, `${ind}  `, inLazy);
        out.push(`${ind}  ${sVar} += (${iVar} ? "," : "") + ${itStr};`);
        out.push(`${ind}}`);
        out.push(`${ind}${sVar} += "]";`);
        return sVar;
      }
      case "tuple": {
        const arrVar = this.tsTypes ? this.v("_st") : expr;
        if (this.tsTypes) out.push(`${ind}const ${arrVar} = ${expr} as readonly unknown[];`);
        if (node.items.length === 0 && node.rest === undefined) return '"[]"';
        const sVar = this.v("_s");
        out.push(`${ind}let ${sVar} = "[";`);
        for (let i = 0; i < node.items.length; i++) {
          const tv = this.v("_ti");
          out.push(`${ind}const ${tv} = ${arrVar}[${i}];`);
          const ts = this.emitStringifyExpr(node.items[i]!, tv, out, ind, inLazy);
          out.push(`${ind}${sVar} += ${i > 0 ? '"," + ' : ""}${ts};`);
        }
        if (node.rest !== undefined) {
          const iVar = this.v("_i");
          out.push(
            `${ind}for (let ${iVar} = ${node.items.length}; ${iVar} < ${arrVar}.length; ${iVar}++) {`,
          );
          const rv = this.v("_tr");
          out.push(`${ind}  const ${rv} = ${arrVar}[${iVar}];`);
          const rs = this.emitStringifyExpr(node.rest, rv, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${sVar} += (${iVar} > 0 ? "," : "") + ${rs};`);
          out.push(`${ind}}`);
        }
        return `${sVar} + "]"`;
      }
      case "record": {
        const objVar = this.emitObjCast(expr, out, ind, "_sr");
        const sVar = this.v("_s");
        const sepVar = this.v("_sep");
        const ks = this.v("_ks");
        const iVar = this.v("_i");
        const k = this.v("_k");
        const kv = this.v("_kv");
        const seen =
          !isNodePureIdentity(node.key, this.analyzed.lazyDefs, "encode") &&
          isEncodableNode(node.key)
            ? this.v("_seen")
            : undefined;
        if (seen) out.push(`${ind}const ${seen} = new Set${this.tsTypes ? "<string>" : ""}();`);
        out.push(`${ind}let ${sVar} = "{";`);
        out.push(`${ind}let ${sepVar} = "";`);
        out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
        out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) {`);
        out.push(`${ind}  const ${k} = ${ks}[${iVar}]${this.tsTypes ? "!" : ""};`);
        let key = k;
        if (seen) {
          key = this.v("_encodedKey");
          const fn = this.emitEncSubFn(node.key);
          out.push(
            `${ind}  const ${key} = ${this.useHelper("claimRecordKey")}(${seen}, ${fn}(${k}${this.subDepthArg(node.key, inLazy)}));`,
          );
        }
        out.push(`${ind}  const ${kv} = ${objVar}[${k}];`);
        out.push(`${ind}  if (${kv} === undefined) continue;`);
        const vs = this.emitStringifyExpr(node.value, kv, out, `${ind}  `, inLazy);
        const kExpr = isNodeStringEscapeFree(node.key)
          ? `'"' + ${key} + '"'`
          : `${this.useHelper("escStr")}(${key})`;
        out.push(`${ind}  ${sVar} += ${sepVar} + ${kExpr} + ":" + ${vs};`);
        out.push(`${ind}  ${sepVar} = ",";`);
        out.push(`${ind}}`);
        return `${sVar} + "}"`;
      }
      case "union":
      case "xor": {
        const sPlan = node.kind === "union" ? synthesizeUnionDispatch(node, "domain") : undefined;
        if (
          sPlan &&
          sPlan.catchAllIndices.length === 0 &&
          sPlan.byType.size === 1 &&
          sPlan.byType.has("object") &&
          sPlan.objectPlan?.kind === "discriminated" &&
          sPlan.objectPlan.cases.every(
            (c) =>
              typeof c.value !== "bigint" &&
              (typeof c.value !== "number" || Number.isFinite(c.value)),
          )
        ) {
          const disc = sPlan.objectPlan;
          const resolved: { readonly value: LiteralValue; readonly fn: string }[] = [];
          let canRes = true;
          for (const c of disc.cases) {
            const objNode = objectBranch(node.options[c.branchIndex]!);
            if (objNode === undefined) {
              canRes = false;
              break;
            }
            const discProp = objNode.props.find((p) => p.key === disc.key);
            if (discProp === undefined) {
              canRes = false;
              break;
            }
            const discKind: "str_safe" | "str_esc" | "num" | "bool" =
              typeof c.value === "string"
                ? isNodeStringEscapeFree(discProp.schema)
                  ? "str_safe"
                  : "str_esc"
                : typeof c.value === "number"
                  ? "num"
                  : "bool";
            resolved.push({
              value: c.value,
              fn: this.emitResidualObjectStrSubFn(objNode, disc.key, discKind),
            });
          }
          if (canRes) {
            const dArg = this.hasLazy && inLazy ? ", _depth" : "";
            const objVar = this.emitObjCast(expr, out, ind, "_suo");
            const sVar = this.v("_su");
            out.push(`${ind}let ${sVar}${this.tsTypes ? ": string" : ""};`);
            const groups = new Map<string, LiteralValue[]>();
            for (const c of resolved) {
              const list = groups.get(c.fn) ?? [];
              list.push(c.value);
              groups.set(c.fn, list);
            }
            out.push(`${ind}switch (${propAccess(objVar, disc.key)}) {`);
            for (const [fn, vals] of groups) {
              for (const val of vals) {
                out.push(`${ind}  case ${serializeLiteral(val)}:`);
              }
              out.push(`${ind}    ${sVar} = ${fn}(${objVar}${dArg});`);
              out.push(`${ind}    break;`);
            }
            out.push(`${ind}  default:`);
            out.push(`${ind}    throw new TypeError("Invalid union discriminator");`);
            out.push(`${ind}}`);
            return sVar;
          }
        }
        const sVar = this.v("_su");
        out.push(`${ind}let ${sVar}${this.tsTypes ? ": string" : ""};`);
        for (let i = 0; i < node.options.length; i++) {
          const opt = node.options[i]!;
          const isFn = this.emitIsSubFn(opt);
          const strFn = this.emitStringifySubFn(opt);
          const dArg = this.subDepthArg(opt, inLazy);
          const kw = i === 0 ? "if" : "} else if";
          out.push(`${ind}${kw} (${isFn}(${expr}${dArg})) {`);
          out.push(`${ind}  ${sVar} = ${strFn}(${expr}${dArg});`);
        }
        out.push(`${ind}} else {`);
        out.push(
          `${ind}  throw new RangeError("No union branch matches within the stringify depth limit");`,
        );
        out.push(`${ind}}`);
        return sVar;
      }
      case "conditional": {
        const condFn = this.emitIsSubFn(node.condition);
        const condCall = `${condFn}(${expr}${this.subDepthArg(node.condition, inLazy)})`;
        const sVar = this.v("_sc");
        out.push(`${ind}let ${sVar}${this.tsTypes ? ": string" : ""};`);
        out.push(`${ind}if (${condCall}) {`);
        if (node.thenBranch !== undefined) {
          const ts = this.emitStringifyExpr(node.thenBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${sVar} = ${ts};`);
        } else {
          out.push(`${ind}  ${sVar} = JSON.stringify(${expr}) ?? "null";`);
        }
        out.push(`${ind}} else {`);
        if (node.elseBranch !== undefined) {
          const es = this.emitStringifyExpr(node.elseBranch, expr, out, `${ind}  `, inLazy);
          out.push(`${ind}  ${sVar} = ${es};`);
        } else {
          out.push(`${ind}  ${sVar} = JSON.stringify(${expr}) ?? "null";`);
        }
        out.push(`${ind}}`);
        return sVar;
      }
      case "codec": {
        if (node.builtin !== undefined) {
          return this.emitBuiltinCodecStringifyExpr(node, expr, out, ind, inLazy);
        }
        if (node.stringifyWireDirect !== undefined) {
          return `${this.useHelper("requireJsonText")}(${this.depExpr(node.stringifyWireDirect)}.call(undefined, ${expr}))`;
        }
        const domVal = this.emitDomainEncoding(node.domain, expr, out, ind, inLazy);
        const wVar = this.v("_cw");
        out.push(`${ind}const ${wVar} = ${this.depExpr(node.encode)}.call(undefined, ${domVal});`);
        const guard = this.emitIsSubFn(node.wire);
        const msg = JSON.stringify("Invalid wire value for codec " + node.name);
        out.push(
          `${ind}if (!${guard}(${wVar}${this.subDepthArg(node.wire, inLazy)})) throw new TypeError(${msg});`,
        );
        return this.emitStringifyExpr(node.wire, wVar, out, ind, inLazy);
      }
      case "lazy": {
        const fn = this.lazyHelper(node.id, "str");
        return `${fn}(${expr}${this.depthArg(inLazy)})`;
      }
    }
  }
}

function hasDistinctEncodeCold(node: IRNode, lazyDefs: ReadonlyMap<string, IRNode>): boolean {
  return walkNodes(
    node,
    (n) =>
      n.kind === "codec" ||
      n.kind === "transform" ||
      n.kind === "default" ||
      n.kind === "catch" ||
      n.kind === "refine",
    lazyDefs,
  );
}

/**
 * Emits natively scoped code fragments for one schema — zero regex renaming required!
 */
export function emitSchemaFragments(schema: AnySchema, opts: EmitOptions): SchemaFragment {
  const maxDepth = depthLimit(schema.__ir, opts.maxDepth);
  const analyzed = analyzeSchema(schema, {
    ...(opts.rejectReDoS !== undefined ? { rejectReDoS: opts.rejectReDoS } : {}),
  });
  const b = new CodeBuilder(analyzed, { ...opts, maxDepth });
  const name = b.name;
  const distinctEncodeCold =
    !b.includeDecode || hasDistinctEncodeCold(analyzed.root, analyzed.lazyDefs);

  const needIsRoot =
    b.includeIs || b.includeValidateStringify || (b.includeDecode && analyzed.isPureIdentity);
  const needStrRoot = b.includeStringify || b.includeValidateStringify;

  const rootBodies: string[] = [];
  const exportFns = opts.exportFns !== false;
  const exp = exportFns ? "export " : "";
  const isFnName = exportFns ? `is${name}` : b.sym("is_root");
  const decodeFnName = exportFns ? `decode${name}` : b.sym("decode_root");
  const parseFnName = exportFns ? `parse${name}` : b.sym("parse_root");
  const encodeFnName = exportFns ? `encode${name}` : b.sym("encode_root");
  const stringifyFnName = exportFns ? `stringify${name}` : b.sym("stringify_root");
  const validateStringifyFnName = exportFns
    ? `validateStringify${name}`
    : b.sym("validateStringify_root");

  const isRoot = b.sym("is_root");
  const paramUnknown = b.tsTypes ? "v: unknown" : "v";
  let emittedIs: string | undefined;
  if (needIsRoot) {
    rootBodies.push(b.emitIsFn(isRoot, analyzed.root, false));
  }
  if (b.includeIs) {
    emittedIs = isFnName;
    const isRet = b.tsTypes
      ? b.outTypeExpr !== "unknown"
        ? `: v is ${b.outTypeExpr}`
        : ": boolean"
      : "";
    if (exportFns) {
      rootBodies.push(
        `export function ${isFnName}(${paramUnknown})${isRet} { return ${isRoot}(v); }`,
      );
    }
  }

  const isRootOutUnknown =
    analyzed.root.kind === "unknown" ||
    (analyzed.root.kind === "conditional" &&
      (analyzed.root.thenBranch === undefined || analyzed.root.elseBranch === undefined));
  const isRootInUnknown = isRootOutUnknown || analyzed.root.kind === "catch";

  // A stateful callback may give a different answer during diagnostic replay.
  // Do not turn a rejected input into a failure with no actionable issue.
  const failureBody = (cold: string) => {
    const type = b.tsTypes ? `: ${ISSUE_TYPE}[]` : "";
    return (
      `  const issues${type} = [];\n` +
      `  ${cold}(v, [], issues);\n` +
      `  if (!issues.length) issues.push({ path: [], code: "custom", message: "Validation failed during the initial pass" });\n` +
      `  return { ok: false, issues };\n}`
    );
  };

  let emittedDecode: string | undefined;
  let emittedParse: string | undefined;
  let emittedColdRoot: string | undefined;
  if (b.includeDecode) {
    emittedDecode = decodeFnName;
    const pure = analyzed.isPureIdentity;
    const decRoot = b.sym("dec_root");
    const coldRoot = b.sym("cold_root");
    emittedColdRoot = coldRoot;
    if (!pure) rootBodies.push(b.emitDecFn(decRoot, analyzed.root, false));
    rootBodies.push(b.emitColdFn(coldRoot, analyzed.root, "decode", false));

    const decRet = b.tsTypes
      ? b.outTypeExpr !== "unknown"
        ? `: _Result<${b.outTypeExpr}>`
        : `: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly issues: readonly ${ISSUE_TYPE}[] }`
      : "";
    const okCast =
      b.tsTypes && b.outTypeExpr !== "unknown" && !isRootOutUnknown ? ` as ${b.outTypeExpr}` : "";
    const fastPath = pure
      ? `  if (${isRoot}(v)) return { ok: true, value: v${okCast} };\n`
      : `  const r = ${decRoot}(v);\n  if (r !== _FAIL) return { ok: true, value: r${okCast} };\n`;
    rootBodies.push(
      `${exp}function ${decodeFnName}(${paramUnknown})${decRet} {\n` +
        fastPath +
        failureBody(coldRoot),
    );

    if (b.includeParse) {
      emittedParse = parseFnName;
      const errCls = b.useHelper("ValidationError");
      const parseRet = b.tsTypes ? `: ${b.outTypeExpr}` : "";
      rootBodies.push(
        `${exp}function ${parseFnName}(${paramUnknown})${parseRet} {\n` +
          `  const r = ${decodeFnName}(v);\n` +
          `  if (!r.ok) throw new ${errCls}(r.issues);\n` +
          `  return r.value;\n` +
          `}`,
      );
    }
  }

  let emittedEncode: string | undefined;
  let emittedColdEncRoot: string | undefined;
  if (b.includeEncode && analyzed.isEncodable) {
    emittedEncode = encodeFnName;
    const encParam = b.tsTypes ? `v: ${b.outTypeExpr}` : "v";
    const encRet = b.tsTypes
      ? b.inTypeExpr !== "unknown"
        ? `: _Result<${b.inTypeExpr}>`
        : `: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly issues: readonly ${ISSUE_TYPE}[] }`
      : "";
    if (!distinctEncodeCold && emittedDecode !== undefined) {
      const needsReadonlyCast =
        b.tsTypes &&
        b.inTypeExpr !== "unknown" &&
        b.outTypeExpr !== b.inTypeExpr &&
        walkNodes(analyzed.root, (n) => n.kind === "readonly", analyzed.lazyDefs);
      const cast = needsReadonlyCast ? ` as _Result<${b.inTypeExpr}>` : "";
      rootBodies.push(
        `${exp}function ${encodeFnName}(${encParam})${encRet} { return ${emittedDecode}(v)${cast}; }`,
      );
    } else {
      const encRoot = b.sym("enc_root");
      const coldEncRoot = b.sym("coldEnc_root");
      emittedColdEncRoot = coldEncRoot;
      rootBodies.push(b.emitEncFn(encRoot, analyzed.root, false));
      rootBodies.push(b.emitColdFn(coldEncRoot, analyzed.root, "encode", false));

      const okCast =
        b.tsTypes && b.inTypeExpr !== "unknown" && !isRootInUnknown ? ` as ${b.inTypeExpr}` : "";
      rootBodies.push(
        `${exp}function ${encodeFnName}(${encParam})${encRet} {\n` +
          `  const r = ${encRoot}(v);\n` +
          `  if (r !== _FAIL) return { ok: true, value: r${okCast} };\n` +
          failureBody(coldEncRoot),
      );
    }
  }

  let emittedStringify: string | undefined;
  const strRoot = b.sym("str_root");
  if (needStrRoot) {
    rootBodies.push(b.emitStringifyFn(strRoot, analyzed.root, false));
  }
  if (b.includeStringify) {
    emittedStringify = stringifyFnName;
    if (exportFns) {
      const strParam = b.tsTypes ? `v: ${b.outTypeExpr}` : "v";
      rootBodies.push(
        `export function ${stringifyFnName}(${strParam})${b.tsTypes ? ": string" : ""} { return ${strRoot}(v); }`,
      );
    }
  }

  let emittedValidateStringify: string | undefined;
  if (b.includeValidateStringify) {
    emittedValidateStringify = validateStringifyFnName;
    let domainColdFn: string;
    if (emittedColdEncRoot !== undefined) {
      domainColdFn = emittedColdEncRoot;
    } else if (!distinctEncodeCold && emittedColdRoot !== undefined) {
      domainColdFn = emittedColdRoot;
    } else {
      const coldDomRoot = b.sym("coldEnc_root");
      rootBodies.push(b.emitColdFn(coldDomRoot, analyzed.root, "encode", false));
      domainColdFn = coldDomRoot;
    }
    const desc = b.useHelper("describeType");
    const vsRet = b.tsTypes
      ? b.outTypeExpr !== "unknown"
        ? ": _Result<string>"
        : `: { readonly ok: true; readonly value: string } | { readonly ok: false; readonly issues: readonly ${ISSUE_TYPE}[] }`
      : "";
    const issuesDecl = b.tsTypes ? `const issues: ${ISSUE_TYPE}[] = [];` : "const issues = [];";
    rootBodies.push(
      `${exp}function ${validateStringifyFnName}(${paramUnknown})${vsRet} {\n` +
        `  if (${isRoot}(v)) return ${b.useHelper("checkedJson")}(() => ${strRoot}(v));\n` +
        `  ${issuesDecl}\n` +
        `  ${domainColdFn}(v, [], issues);\n` +
        `  if (issues.length === 0) issues.push({ path: [], code: "invalid_type", expected: "valid domain value", received: ${desc}(v) });\n` +
        `  return { ok: false, issues };\n` +
        `}`,
    );
  }

  const preamble: string[] = [];
  for (const fmt of [...b.usedFormats].sort()) {
    const re = FORMAT_PATTERNS[fmt as keyof typeof FORMAT_PATTERNS];
    preamble.push(`const ${b.sym(`fmt_${fmt.replace(/-/g, "_")}`)} = /${re.source}/${re.flags};`);
  }
  for (let i = 0; i < analyzed.regexps.length; i++) {
    const re = analyzed.regexps[i]!;
    const name = b.sym(`re${i}`);
    if ("parts" in re) {
      const parts = `[${re.parts.map(emitTemplatePart).join(",")}]`;
      preamble.push(`const ${name}_parts = ${parts}${b.tsTypes ? " as const" : ""};`);
      preamble.push(
        `const ${name} = {test: (x${b.tsTypes ? ": string" : ""}) => ${b.useHelper("matchTemplate")}(${name}_parts,x)};`,
      );
    } else {
      preamble.push(`const ${name} = /${patternSource(re)}/${re.flags.replace(/[gy]/g, "")};`);
    }
  }

  let bindFnName: string | undefined;
  if (analyzed.deps.length > 0) {
    bindFnName = exportFns ? `__bind_${name}_Deps` : b.sym("bindDeps");
    const fnType = b.tsTypes ? "((...args: unknown[]) => unknown)[]" : "";
    preamble.push(`let ${b.sym("deps")}${b.tsTypes ? `: ${fnType}` : ""} = [];`);
    preamble.push(
      `${exp}function ${bindFnName}(deps${b.tsTypes ? ": readonly unknown[]" : ""})${b.tsTypes ? ": void" : ""} { ${b.sym("deps")} = deps${b.tsTypes ? ` as ${fnType}` : ""}; }`,
    );
  }

  const body = [preamble.join("\n"), ...b.helperFns, ...rootBodies]
    .filter((s) => s.length > 0)
    .join("\n\n");

  return {
    body,
    usedHelpers: b.usedHelpers,
    needsFailSentinel: b.usesFailSentinel,
    ...(bindFnName !== undefined ? { bindFnName } : {}),
    fnNames: {
      ...(emittedIs !== undefined ? { is: emittedIs } : {}),
      ...(emittedDecode !== undefined ? { decode: emittedDecode } : {}),
      ...(emittedParse !== undefined ? { parse: emittedParse } : {}),
      ...(emittedEncode !== undefined ? { encode: emittedEncode } : {}),
      ...(emittedStringify !== undefined
        ? { stringify: exportFns ? emittedStringify : b.sym("str_root") }
        : {}),
      ...(emittedValidateStringify !== undefined
        ? { validateStringify: emittedValidateStringify }
        : {}),
      ...(bindFnName !== undefined ? { bindDeps: bindFnName } : {}),
    },
    analyzed,
  };
}

export function emitSchemaModule(schema: AnySchema, opts: EmitOptions): EmittedArtifact {
  const frag = emitSchemaFragments(schema, opts);
  const ts = opts.tsTypes ?? false;
  const runtimeImport = opts.runtimeImport ?? "schemora/runtime";
  const header: string[] = [
    "// Generated by schemora AOT compiler — zero eval, CSP & Bun AOT safe.",
    'export const mode="aot";',
  ];
  if (frag.usedHelpers.size > 0) {
    const specs = [...frag.usedHelpers].sort().map((h) => `${h} as _${h}`);
    header.push(`import { ${specs.join(", ")} } from ${JSON.stringify(runtimeImport)};`);
  }
  if (ts) header.push(emitTypeDeclarations(runtimeImport));
  if (frag.needsFailSentinel) header.push("const _FAIL = Symbol();");

  return {
    code: `${[header.join("\n"), frag.body].filter((s) => s.length > 0).join("\n\n")}\n`,
    analyzed: frag.analyzed,
  };
}
