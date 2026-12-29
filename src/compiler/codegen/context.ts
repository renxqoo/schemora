import { sanitizeIdent } from "../../core/utils.ts";
import type { IRNode, ObjectNode, RefineNode, StringPattern } from "../../ir/ast.ts";
import { selectedMethods, type CompileSchemaOptions } from "../../ir/compile-methods.ts";
import type { BuiltinFormat } from "../../ir/format-patterns.ts";
import { patternKey } from "../../ir/regex.ts";
import type { AnalyzedSchema } from "../mid/types.ts";
import { NodeInterner } from "./intern.ts";
import { objLiteralKey } from "./utils.ts";

const DASH_RE = /-/g;

type RuntimeExports = typeof import("../../runtime/index.ts");
type RuntimeHelper<K extends keyof RuntimeExports> = K;

export type HelperName = RuntimeHelper<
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
  | "mergeJsonStrings"
  | "shareUnchanged"
  | "hasOwn"
  | "describeType"
  | "matchesMime"
  | "readDateTime"
  | "isRealMap"
  | "isRealSet"
  | "isRealUint8Array"
  | "isRealBlob"
  | "isRealFile"
  | "toRecordKey"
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
  | "isCoerceStringWire"
>;

export const ISSUE_TYPE = "_Issue";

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

export function objectHeaderGuard(expr: string, failStmt: string): string {
  return `if (typeof ${expr} !== "object" || ${expr} === null || Array.isArray(${expr})) ${failStmt}`;
}

/**
 * Shared emission context holding schema configuration, symbol allocation,
 * lazy runtime/format/regexp tracking, separated const vs function declarations,
 * and sub-function deduplication caches.
 */
export class EmitContext {
  private varSeq = 0;
  private fnSeq = 0;
  readonly interner: NodeInterner;
  readonly isSubCache = new Map<string, string>();
  readonly decSubCache = new Map<string, string>();
  readonly coldSubCache = new Map<string, string>();
  readonly encSubCache = new Map<string, string>();
  readonly strSubCache = new Map<string, string>();
  readonly isResidualCache = new Map<string, string>();
  readonly decResidualCache = new Map<string, string>();
  readonly encResidualCache = new Map<string, string>();
  readonly coldResidualCache = new Map<string, string>();
  readonly strResidualCache = new Map<string, string>();
  readonly lazyHelpers = new Set<string>();
  private readonly ownCheckCache = new Map<string, string>();
  private readonly tagSetCache = new Map<string, string>();
  private readonly mimeListCache = new Map<string, string>();
  readonly constDecls: string[] = [];
  readonly helperFns: string[] = [];
  readonly usedHelpers = new Set<HelperName>();
  readonly usedFormats = new Set<BuiltinFormat>();
  readonly usedRegexps = new Set<number>();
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
    this.interner = new NodeInterner(analyzed.depIndex);
    this.interner.indexSubgraph(analyzed.root);
    for (const def of analyzed.lazyDefs.values()) {
      this.interner.indexSubgraph(def);
    }
  }

  depId(val: unknown): number {
    const idx = this.analyzed.depIndex.get(val);
    if (idx === undefined) throw new Error("Unregistered dependency");
    return idx;
  }

  nodeKey(node: IRNode): string {
    return this.interner.nodeKey(node);
  }

  residualObjectKey(node: ObjectNode, skipKey: string): string {
    return this.interner.residualObjectKey(node, skipKey);
  }

  shouldOutline(node: IRNode, isTopOfFn: boolean): boolean {
    return this.interner.shouldOutline(node, isTopOfFn);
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
    this.usedRegexps.add(idx);
    return `${this.scope}re${idx}`;
  }

  fmtName(fmt: BuiltinFormat): string {
    this.usedFormats.add(fmt);
    return `${this.scope}fmt_${fmt.replace(DASH_RE, "_")}`;
  }

  depExpr(val: unknown): string {
    const idx = this.depId(val);
    return this.tsTypes ? `${this.scope}deps[${idx}]!` : `${this.scope}deps[${idx}]`;
  }

  useHelper(name: HelperName): string {
    this.usedHelpers.add(name);
    return `_${name}`;
  }

  emitObjCast(expr: string, out: string[], ind: string, prefix: string): string {
    if (!this.tsTypes) return expr;
    const objVar = this.v(prefix);
    out.push(`${ind}const ${objVar} = ${expr} as _Obj;`);
    return objVar;
  }

  get hasLazy(): boolean {
    return this.analyzed.lazyDefs.size > 0;
  }

  // Register before emitting the body so recursive edges and indirect callers
  // (e.g. granular stringifiers) share the same helper declaration.
  ensureLazyHelper(
    id: string,
    op:
      "is" | "dec" | "enc" | "cold" | "coldEnc" | "coldDom" | "str" | "strEsc" | "strU" | "strUEsc",
    emit: (name: string, def: IRNode) => string,
  ): string {
    const name = this.sym(`${op}_lazy_${this.analyzed.lazyFnIds.get(id)!}`);
    if (!this.lazyHelpers.has(name)) {
      this.lazyHelpers.add(name);
      const def = this.analyzed.lazyDefs.get(id)!;
      this.helperFns.push(emit(name, def));
    }
    return name;
  }

  budgetArg(node: RefineNode, inDepthScope: boolean): string {
    return node.check.usesDepth ? `, ${this.maxDepth}${inDepthScope ? " - _depth" : ""}` : "";
  }

  depthArg(inDepthScope: boolean): string {
    return inDepthScope ? ", _depth + 1" : ", 1";
  }

  subDepthArg(target: IRNode, inDepthScope: boolean): string {
    if (target.kind === "lazy") return this.depthArg(inDepthScope);
    return this.hasLazy && inDepthScope ? ", _depth" : "";
  }

  hasOwn(obj: string, key: string): string {
    const check = this.targetEngine === "v8" ? this.useHelper("hasOwn") : "Object.hasOwn";
    return `${check}(${obj}, ${key})`;
  }

  emitOwnCheckFn(keys: readonly string[]): string {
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

  emitTagSet(values: readonly string[]): string {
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
    this.constDecls.push(decl);
    return id;
  }

  mimeListConst(mime: readonly string[]): string {
    const cacheKey = JSON.stringify(mime);
    const cached = this.mimeListCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const id = this.fnName("mime");
    this.mimeListCache.set(cacheKey, id);
    const decl = this.tsTypes
      ? `const ${id}: readonly string[] = ${cacheKey};`
      : `const ${id} = ${cacheKey};`;
    this.constDecls.push(decl);
    return id;
  }
}
