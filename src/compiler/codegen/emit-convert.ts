import type { IRNode, ObjectNode, UnionNode } from "../../ir/ast.ts";
import {
  canAcceptUndefined,
  canReturnSameRef,
  hasPropertyDefault,
  isGuaranteedStringOutput,
  isNodePureIdentity,
  isSafePlainKey,
} from "../../ir/properties.ts";
import {
  emitBuiltinCodecWireCheck,
  emitBuiltinDecode,
  emitBuiltinEncode,
  emitBuiltinTransformExpr,
  emitFallback,
} from "./builtins.ts";
import { objectHeaderGuard, type EmitContext } from "./context.ts";
import { emitIsCheck, emitIsSubFn } from "./emit-is.ts";
import { emitObjectBounds, emitRejectUnknown, planObjectLayout } from "./object-plan.ts";
import { emitUnionDispatch } from "./union-dispatch.ts";
import { findUsedIdentifiers, objLiteralKey, propAccess } from "./utils.ts";

export type ConvertMode = "decode" | "encode";

function emitLazyConvert(ctx: EmitContext, id: string, mode: ConvertMode): string {
  return ctx.ensureLazyHelper(id, mode === "decode" ? "dec" : "enc", (name, def) =>
    emitConvertFn(ctx, name, def, mode, true),
  );
}

/**
 * Emits a zero-wrapper internal converter `_dec(v)` / `_enc(v)` returning `value | _FAIL`.
 */
export function emitConvertFn(
  ctx: EmitContext,
  fnId: string,
  node: IRNode,
  mode: ConvertMode,
  isLazyDef = false,
  isSubFn = false,
): string {
  ctx.usesFailSentinel = true;
  const inDepth = isLazyDef || (isSubFn && ctx.hasLazy);
  const bodyLines: string[] = [];
  if (isLazyDef) {
    bodyLines.push(`  if (_depth > ${ctx.maxDepth}) return _FAIL;`);
  }
  const outExpr = emitConvertNode(ctx, node, "v", bodyLines, "  ", inDepth, mode, true);
  if (outExpr !== "_FAIL") {
    bodyLines.push(`  return ${outExpr};`);
  }
  const vName = findUsedIdentifiers(bodyLines, ["v"]).has("v") ? "v" : "_v";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const param = `${ctx.tsTypes ? `${vName}: unknown` : vName}${depthParam}`;
  const ret = ctx.tsTypes ? ": unknown" : "";
  return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "}"].join("\n");
}

export function emitConvertSubFn(ctx: EmitContext, node: IRNode, mode: ConvertMode): string {
  if (node.kind === "lazy") return emitLazyConvert(ctx, node.id, mode);
  const cache = mode === "decode" ? ctx.decSubCache : ctx.encSubCache;
  const key = ctx.nodeKey(node);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName(mode === "decode" ? "dec" : "enc");
  cache.set(key, id);
  ctx.helperFns.push(emitConvertFn(ctx, id, node, mode, false, true));
  return id;
}

function emitConvertNode(
  ctx: EmitContext,
  node: IRNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  mode: ConvertMode,
  isTopOfFn = false,
): string {
  if (ctx.shouldOutline(node, isTopOfFn)) {
    const fn = emitConvertSubFn(ctx, node, mode);
    const rv = ctx.v(mode === "decode" ? "_sd" : "_se");
    out.push(`${ind}const ${rv} = ${fn}(${expr}${ctx.subDepthArg(node, inLazy)});`);
    out.push(`${ind}if (${rv} === _FAIL) return _FAIL;`);
    return rv;
  }

  switch (node.kind) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "blob":
    case "uint8array":
    case "symbol":
    case "null":
    case "undefined":
    case "unknown":
    case "never":
    case "literal":
    case "enum":
    case "instanceof":
    case "custom":
      emitIsCheck(ctx, node, expr, out, ind, inLazy, false, "return _FAIL;");
      return expr;
    case "optional":
    case "readonly":
      return emitConvertNode(ctx, node.inner, expr, out, ind, inLazy, mode);
    case "nullable": {
      if (isNodePureIdentity(node.inner, ctx.analyzed.lazyDefs, mode)) {
        emitIsCheck(ctx, node, expr, out, ind, inLazy, false, "return _FAIL;");
        return expr;
      }
      const res = ctx.v("_nl");
      out.push(`${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""} = null;`);
      out.push(`${ind}if (${expr} !== null) {`);
      const innerRes = emitConvertNode(ctx, node.inner, expr, out, `${ind}  `, inLazy, mode);
      out.push(`${ind}  ${res} = ${innerRes};`);
      out.push(`${ind}}`);
      return res;
    }
    case "undefinable": {
      if (isNodePureIdentity(node.inner, ctx.analyzed.lazyDefs, mode)) {
        emitIsCheck(ctx, node, expr, out, ind, inLazy, false, "return _FAIL;");
        return expr;
      }
      const res = ctx.v("_ud");
      out.push(`${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""} = undefined;`);
      out.push(`${ind}if (${expr} !== undefined) {`);
      const innerRes = emitConvertNode(ctx, node.inner, expr, out, `${ind}  `, inLazy, mode);
      out.push(`${ind}  ${res} = ${innerRes};`);
      out.push(`${ind}}`);
      return res;
    }
    case "default": {
      if (mode === "encode") {
        return emitConvertNode(ctx, node.inner, expr, out, ind, inLazy, "encode");
      }
      const res = ctx.v("_df");
      out.push(`${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""};`);
      out.push(`${ind}if (${expr} === undefined) {`);
      emitFallback(ctx, node.defaultValue, node.isFactory, res, out, `${ind}  `);
      out.push(`${ind}} else {`);
      const innerRes = emitConvertNode(ctx, node.inner, expr, out, `${ind}  `, inLazy, "decode");
      out.push(`${ind}  ${res} = ${innerRes};`);
      out.push(`${ind}}`);
      return res;
    }
    case "catch": {
      if (mode === "encode") {
        return emitConvertNode(ctx, node.inner, expr, out, ind, inLazy, "encode");
      }
      const subFn = emitConvertSubFn(ctx, node.inner, "decode");
      const res = ctx.v("_ct");
      out.push(
        `${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""} = ${subFn}(${expr}${ctx.subDepthArg(node.inner, inLazy)});`,
      );
      out.push(`${ind}if (${res} === _FAIL) {`);
      emitFallback(ctx, node.fallbackValue, node.isFactory, res, out, `${ind}  `);
      out.push(`${ind}}`);
      return res;
    }
    case "object":
      out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) return _FAIL;`);
      return emitObjectBody(
        ctx,
        node,
        ctx.emitObjCast(expr, out, ind, "_o"),
        out,
        ind,
        inLazy,
        mode,
        undefined,
        true,
      );
    case "array":
    case "tuple":
    case "map":
    case "record":
    case "set":
      return emitCollection(ctx, node, expr, out, ind, inLazy, mode);
    case "union":
      return emitUnionConvert(ctx, node, expr, out, ind, inLazy, mode);
    case "xor": {
      const mc = ctx.v("_xc");
      const win = ctx.v("_xw");
      out.push(`${ind}let ${mc} = 0;`);
      out.push(`${ind}let ${win}${ctx.tsTypes ? ": unknown" : ""} = _FAIL;`);
      for (const opt of node.options) {
        const fn = emitConvertSubFn(ctx, opt, mode);
        const br = ctx.v("_xb");
        out.push(`${ind}const ${br} = ${fn}(${expr}${ctx.subDepthArg(opt, inLazy)});`);
        out.push(`${ind}if (${br} !== _FAIL) { if (++${mc} > 1) return _FAIL; ${win} = ${br}; }`);
      }
      out.push(`${ind}if (${mc} !== 1) return _FAIL;`);
      return win;
    }
    case "conditional": {
      let condCall: string;
      if (mode === "decode") {
        const condFn = emitConvertSubFn(ctx, node.condition, "decode");
        condCall = `${condFn}(${expr}${ctx.subDepthArg(node.condition, inLazy)}) !== _FAIL`;
      } else {
        const condFn = emitIsSubFn(ctx, node.condition);
        condCall = `${condFn}(${expr}${ctx.subDepthArg(node.condition, inLazy)})`;
      }
      const res = ctx.v("_cf");
      if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
        out.push(`${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""};`);
        out.push(`${ind}if (${condCall}) {`);
        const tr = emitConvertNode(ctx, node.thenBranch, expr, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${res} = ${tr};`);
        out.push(`${ind}} else {`);
        const er = emitConvertNode(ctx, node.elseBranch, expr, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${res} = ${er};`);
        out.push(`${ind}}`);
      } else if (node.thenBranch !== undefined) {
        out.push(`${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""} = ${expr};`);
        out.push(`${ind}if (${condCall}) {`);
        const tr = emitConvertNode(ctx, node.thenBranch, expr, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${res} = ${tr};`);
        out.push(`${ind}}`);
      } else if (node.elseBranch !== undefined) {
        out.push(`${ind}let ${res}${ctx.tsTypes ? ": unknown" : ""} = ${expr};`);
        out.push(`${ind}if (!(${condCall})) {`);
        const er = emitConvertNode(ctx, node.elseBranch, expr, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${res} = ${er};`);
        out.push(`${ind}}`);
      } else {
        out.push(`${ind}const ${res}${ctx.tsTypes ? ": unknown" : ""} = ${expr};`);
      }
      return res;
    }
    case "intersection": {
      const leftRes = emitConvertNode(ctx, node.left, expr, out, ind, inLazy, mode);
      let rExpr = expr;
      if (ctx.tsTypes) {
        rExpr = ctx.v("_ir");
        out.push(`${ind}const ${rExpr}: unknown = ${expr};`);
      }
      const rightRes = emitConvertNode(ctx, node.right, rExpr, out, ind, inLazy, mode);
      const mVar = ctx.v("_ix");
      out.push(
        `${ind}const ${mVar} = ${ctx.useHelper("mergeIntersect")}(${leftRes}, ${rightRes});`,
      );
      out.push(`${ind}if (!${mVar}.ok) return _FAIL;`);
      return `${mVar}.value`;
    }
    case "refine": {
      const innerRes = emitConvertNode(ctx, node.inner, expr, out, ind, inLazy, mode);
      const checked = mode === "decode" ? innerRes : expr;
      out.push(
        `${ind}try { if (!${ctx.depExpr(node.check.fn)}.call(undefined, ${checked}${ctx.budgetArg(node, inLazy)})) return _FAIL; } catch { return _FAIL; }`,
      );
      return innerRes;
    }
    case "codec": {
      if (mode === "decode") {
        if (node.builtin === "jsonString") {
          out.push(`${ind}if (typeof ${expr} !== "string") return _FAIL;`);
          const decVar = ctx.v("_cd");
          out.push(`${ind}let ${decVar}${ctx.tsTypes ? ": unknown" : ""};`);
          out.push(`${ind}try { ${decVar} = JSON.parse(${expr}); } catch { return _FAIL; }`);
          return emitConvertNode(ctx, node.domain, decVar, out, ind, inLazy, "decode");
        }
        if (node.builtin !== undefined) {
          const wirePred = emitBuiltinCodecWireCheck(ctx, node.builtin, expr);
          let wireRes: string;
          if (wirePred !== null) {
            out.push(`${ind}if (!${wirePred}) return _FAIL;`);
            wireRes = expr;
          } else {
            wireRes = emitConvertNode(ctx, node.wire, expr, out, ind, inLazy, "decode");
          }
          const decVar = ctx.v("_cd");
          emitBuiltinDecode(ctx, node.builtin, wireRes, decVar, out, ind, false, false);
          return emitConvertNode(ctx, node.domain, decVar, out, ind, inLazy, "decode");
        }
        const wireRes = emitConvertNode(ctx, node.wire, expr, out, ind, inLazy, "decode");
        const decVar = ctx.v("_cd");
        out.push(`${ind}let ${decVar}${ctx.tsTypes ? ": unknown" : ""};`);
        out.push(
          `${ind}try { ${decVar} = ${ctx.depExpr(node.decode)}.call(undefined, ${wireRes}); } catch { return _FAIL; }`,
        );
        return emitConvertNode(ctx, node.domain, decVar, out, ind, inLazy, "decode");
      }
      const domRes = emitConvertNode(ctx, node.domain, expr, out, ind, inLazy, "encode");
      if (node.builtin !== undefined) {
        const encVar = ctx.v("_ce");
        emitBuiltinEncode(ctx, node.builtin, domRes, encVar, out, ind, false);
        if (node.builtin === "jsonString") {
          out.push(`${ind}if (typeof ${encVar} !== "string") return _FAIL;`);
          return encVar;
        }
        const wirePred = emitBuiltinCodecWireCheck(ctx, node.builtin, encVar);
        if (wirePred !== null) {
          out.push(`${ind}if (!${wirePred}) return _FAIL;`);
          return encVar;
        }
        return emitConvertNode(ctx, node.wire, encVar, out, ind, inLazy, "encode");
      }
      const encVar = ctx.v("_ce");
      out.push(`${ind}let ${encVar}${ctx.tsTypes ? ": unknown" : ""};`);
      out.push(
        `${ind}try { ${encVar} = ${ctx.depExpr(node.encode)}.call(undefined, ${domRes}); } catch { return _FAIL; }`,
      );
      return emitConvertNode(ctx, node.wire, encVar, out, ind, inLazy, "encode");
    }
    case "transform": {
      if (mode === "encode") {
        out.push(`${ind}return _FAIL;`);
        return "_FAIL";
      }
      const innerRes = emitConvertNode(ctx, node.inner, expr, out, ind, inLazy, "decode");
      if (node.builtin !== undefined) {
        const innerAlreadyStr =
          node.inner.kind === "string" ||
          (node.inner.kind === "transform" && node.inner.builtin !== undefined);
        if (!isGuaranteedStringOutput(node.inner)) {
          out.push(`${ind}if (typeof ${innerRes} !== "string") return _FAIL;`);
        }
        const trVar = ctx.v("_tr");
        out.push(
          `${ind}const ${trVar} = ${emitBuiltinTransformExpr(ctx, node.builtin, innerRes, !innerAlreadyStr)};`,
        );
        return trVar;
      }
      const trVar = ctx.v("_tr");
      out.push(`${ind}let ${trVar}${ctx.tsTypes ? ": unknown" : ""};`);
      out.push(
        `${ind}try { ${trVar} = ${ctx.depExpr(node.fn)}.call(undefined, ${innerRes}); } catch { return _FAIL; }`,
      );
      return emitConvertNode(ctx, node.output, trVar, out, ind, inLazy, "decode");
    }
    case "lazy": {
      const lv = ctx.v("_lz");
      const fn = emitLazyConvert(ctx, node.id, mode);
      out.push(`${ind}const ${lv} = ${fn}(${expr}${ctx.depthArg(inLazy)});`);
      out.push(`${ind}if (${lv} === _FAIL) return _FAIL;`);
      return lv;
    }
    default: {
      const _: never = node;
      void _;
      return expr;
    }
  }
}

function emitCollection(
  ctx: EmitContext,
  node: Extract<IRNode, { kind: "array" | "tuple" | "record" | "set" | "map" }>,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  mode: ConvertMode,
): string {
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
      const arrOut = ctx.v("_arr");
      const lenVar = ctx.v("_len");
      const iVar = ctx.v("_i");
      const itemPure = isNodePureIdentity(node.item, ctx.analyzed.lazyDefs, mode);
      out.push(`${ind}const ${lenVar} = ${expr}.length;`);
      out.push(`${ind}const ${arrOut} = new Array${ctx.tsTypes ? "<unknown>" : ""}(${lenVar});`);
      out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${lenVar}; ${iVar}++) {`);
      const itVar = ctx.v("_it");
      out.push(`${ind}  const ${itVar}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
      if (itemPure) {
        emitIsCheck(ctx, node.item, itVar, out, `${ind}  `, inLazy, false, "return _FAIL;");
        out.push(`${ind}  ${arrOut}[${iVar}] = ${itVar};`);
      } else {
        const converted = emitConvertNode(ctx, node.item, itVar, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${arrOut}[${iVar}] = ${converted};`);
      }
      out.push(`${ind}}`);
      if (node.unique) {
        out.push(`${ind}if (!${ctx.useHelper("hasUniqueItems")}(${arrOut})) return _FAIL;`);
      }
      if (!canReturnSameRef(node.item)) return arrOut;
      const shared = ctx.v("_shared");
      out.push(`${ind}const ${shared}=${ctx.useHelper("shareUnchanged")}(${expr},${arrOut});`);
      return shared;
    }
    case "tuple": {
      const lenCheck =
        node.rest === undefined
          ? `${expr}.length !== ${node.items.length}`
          : `${expr}.length < ${node.items.length}`;
      out.push(`${ind}if (!Array.isArray(${expr}) || ${lenCheck}) return _FAIL;`);
      const arrOut = ctx.v("_tup");
      out.push(
        `${ind}const ${arrOut} = new Array${ctx.tsTypes ? "<unknown>" : ""}(${expr}.length);`,
      );
      for (let i = 0; i < node.items.length; i++) {
        const tv = ctx.v("_t");
        out.push(`${ind}const ${tv}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${i}];`);
        const dr = emitConvertNode(ctx, node.items[i]!, tv, out, ind, inLazy, mode);
        out.push(`${ind}${arrOut}[${i}] = ${dr};`);
      }
      if (node.rest !== undefined) {
        const iVar = ctx.v("_i");
        const lenVar = ctx.v("_len");
        const rv = ctx.v("_rt");
        out.push(
          `${ind}for (let ${iVar} = ${node.items.length}, ${lenVar} = ${expr}.length; ${iVar} < ${lenVar}; ${iVar}++) {`,
        );
        out.push(`${ind}  const ${rv}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
        const dr = emitConvertNode(ctx, node.rest, rv, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${arrOut}[${iVar}] = ${dr};`);
        out.push(`${ind}}`);
      }
      return arrOut;
    }
    case "record": {
      out.push(`${ind}${objectHeaderGuard(expr, "return _FAIL;")}`);
      if (node.plainObject) {
        const pVar = ctx.v("_rp");
        out.push(
          `${ind}const ${pVar}${ctx.tsTypes ? ": unknown" : ""} = Object.getPrototypeOf(${expr});`,
        );
        out.push(`${ind}if (${pVar} !== Object.prototype && ${pVar} !== null) return _FAIL;`);
      }
      const objVar = ctx.emitObjCast(expr, out, ind, "_rec");
      const recOut = ctx.v("_ro");
      const keysVar = ctx.v("_ks");
      const iVar = ctx.v("_i");
      const kVar = ctx.v("_k");
      const rv = ctx.v("_rv");
      out.push(`${ind}const ${keysVar} = Object.keys(${objVar});`);
      if (node.minProps !== undefined) {
        out.push(`${ind}if (${keysVar}.length < ${node.minProps}) return _FAIL;`);
      }
      if (node.maxProps !== undefined) {
        out.push(`${ind}if (${keysVar}.length > ${node.maxProps}) return _FAIL;`);
      }
      out.push(`${ind}const ${recOut}${ctx.tsTypes ? ": Record<string, unknown>" : ""} = {};`);
      out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${keysVar}.length; ${iVar}++) {`);
      out.push(`${ind}  const ${kVar} = ${keysVar}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
      const dk = emitConvertNode(ctx, node.key, kVar, out, `${ind}  `, inLazy, mode);
      out.push(`${ind}  const ${rv} = ${objVar}[${kVar}];`);
      const dv = emitConvertNode(ctx, node.value, rv, out, `${ind}  `, inLazy, mode);
      if (isNodePureIdentity(node.key, ctx.analyzed.lazyDefs, mode)) {
        out.push(`${ind}  ${ctx.useHelper("setSafeProp")}(${recOut}, ${kVar}, ${dv});`);
      } else {
        const rkStr = ctx.v("_rks");
        out.push(`${ind}  const ${rkStr} = ${ctx.useHelper("toRecordKey")}(${dk});`);
        out.push(`${ind}  if (${rkStr} === null) return _FAIL;`);
        out.push(`${ind}  ${ctx.useHelper("setSafeProp")}(${recOut}, ${rkStr}, ${dv});`);
      }
      out.push(`${ind}}`);
      if (!isNodePureIdentity(node.key, ctx.analyzed.lazyDefs, mode)) {
        out.push(`${ind}if (Object.keys(${recOut}).length !== ${keysVar}.length) return _FAIL;`);
      }
      return recOut;
    }
    case "map": {
      const conds = [`!${ctx.useHelper("isRealMap")}(${expr})`];
      if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
      if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
      out.push(`${ind}if (${conds.join(" || ")}) return _FAIL;`);
      const outMap = ctx.v("_mo");
      const kVar = ctx.v("_mk");
      const vVar = ctx.v("_mv");
      out.push(`${ind}const ${outMap} = new Map${ctx.tsTypes ? "<unknown, unknown>" : ""}();`);
      out.push(`${ind}for (const [${kVar}, ${vVar}] of ${expr}.entries()) {`);
      const dk = emitConvertNode(ctx, node.key, kVar, out, `${ind}  `, inLazy, mode);
      const dv = emitConvertNode(ctx, node.value, vVar, out, `${ind}  `, inLazy, mode);
      out.push(`${ind}  ${outMap}.set(${dk}, ${dv});`);
      out.push(`${ind}}`);
      if (node.min !== undefined && node.min > 1) {
        out.push(`${ind}if (${outMap}.size < ${node.min}) return _FAIL;`);
      }
      return outMap;
    }
    case "set": {
      const conds = [`!${ctx.useHelper("isRealSet")}(${expr})`];
      if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
      if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
      out.push(`${ind}if (${conds.join(" || ")}) return _FAIL;`);
      const outSet = ctx.v("_so");
      const itVar = ctx.v("_sv");
      out.push(`${ind}const ${outSet} = new Set${ctx.tsTypes ? "<unknown>" : ""}();`);
      out.push(`${ind}for (const ${itVar} of ${expr}.values()) {`);
      const di = emitConvertNode(ctx, node.item, itVar, out, `${ind}  `, inLazy, mode);
      out.push(`${ind}  ${outSet}.add(${di});`);
      out.push(`${ind}}`);
      if (node.min !== undefined && node.min > 1) {
        out.push(`${ind}if (${outSet}.size < ${node.min}) return _FAIL;`);
      }
      return outSet;
    }
    default: {
      const _: never = node;
      void _;
      return expr;
    }
  }
}

function emitObjectBody(
  ctx: EmitContext,
  node: ObjectNode,
  objVar: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  mode: ConvertMode,
  skipKey?: string,
  checkArray = false,
  extraOwnKeys?: readonly string[],
  skipKeyVal?: string,
): string {
  const side: "wire" | "domain" = mode === "decode" ? "wire" : "domain";

  type Binding = { key: string; valVar: string; hasVar?: string; bit?: number };
  const bindings: (Binding | undefined)[] = new Array<Binding | undefined>(node.props.length);
  const presence: string[] = [];

  if (skipKey !== undefined) {
    const skipIdx = node.props.findIndex((p) => p.key === skipKey);
    if (skipIdx !== -1) {
      bindings[skipIdx] = {
        key: skipKey,
        valVar: skipKeyVal ?? propAccess(objVar, skipKey),
      };
    }
  }

  const plan = planObjectLayout(node, side, skipKey, extraOwnKeys, ctx.analyzed.lazyDefs);

  if (!plan.hasSafeProps) {
    if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) return _FAIL;`);
    for (const { index: pi, prop } of plan.activeProps) {
      const access = propAccess(objVar, prop.key);
      const keyJson = JSON.stringify(prop.key);
      const hasExpr = ctx.hasOwn(objVar, keyJson);
      const defaulted = hasPropertyDefault(prop.schema);
      if (mode === "decode" && defaulted) {
        const rawVar = ctx.v("_r");
        const hasVar = ctx.v("_h");
        out.push(`${ind}const ${hasVar} = ${hasExpr};`);
        out.push(`${ind}const ${rawVar} = ${hasVar} ? ${access} : undefined;`);
        const decoded = emitConvertNode(ctx, prop.schema, rawVar, out, ind, inLazy, mode);
        bindings[pi] = { key: prop.key, valVar: decoded };
      } else if (!prop.optional || defaulted) {
        const rawVar = ctx.v("_r");
        out.push(`${ind}if (!${hasExpr}) return _FAIL;`);
        out.push(`${ind}const ${rawVar} = ${access};`);
        const dr = emitConvertNode(ctx, prop.schema, rawVar, out, ind, inLazy, mode);
        bindings[pi] = { key: prop.key, valVar: dr };
      } else {
        const hasVar = ctx.v("_h");
        const valVar = ctx.v("_opt");
        out.push(`${ind}let ${hasVar} = false;`);
        out.push(`${ind}let ${valVar}${ctx.tsTypes ? ": unknown" : ""};`);
        out.push(`${ind}if (${hasExpr}) {`);
        const rawVar = ctx.v("_r");
        out.push(`${ind}  const ${rawVar} = ${access};`);
        const dr = emitConvertNode(ctx, prop.schema, rawVar, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${valVar} = ${dr};`);
        out.push(`${ind}  ${hasVar} = true;`);
        out.push(`${ind}}`);
        bindings[pi] = { key: prop.key, valVar, hasVar, bit: 1 << presence.length };
        presence.push(hasVar);
      }
    }
  } else {
    let preloadedVar: string | undefined;
    if (plan.preloadedProp !== undefined) {
      preloadedVar = ctx.v("_r");
      out.push(`${ind}const ${preloadedVar} = ${propAccess(objVar, plan.preloadedProp.prop.key)};`);
    }

    for (const { index, prop } of plan.preReqCheap) {
      const rawVar = ctx.v("_r");
      out.push(`${ind}const ${rawVar} = ${propAccess(objVar, prop.key)};`);
      const dr = emitConvertNode(ctx, prop.schema, rawVar, out, ind, inLazy, mode);
      bindings[index] = { key: prop.key, valVar: dr };
    }

    let plVar = "";
    if (plan.needsPlainVar) {
      plVar = ctx.v("_pl");
      out.push(`${ind}const ${plVar} = Object.getPrototypeOf(${objVar}) === Object.prototype;`);
      if (plan.ownReqKeys.length > 0) {
        const ownFn = ctx.emitOwnCheckFn(plan.ownReqKeys);
        out.push(`${ind}if (!${plVar} && !${ownFn}(${objVar})) return _FAIL;`);
      }
    } else if (plan.ownReqKeys.length > 0) {
      const ownFn = ctx.emitOwnCheckFn(plan.ownReqKeys);
      out.push(
        `${ind}if (Object.getPrototypeOf(${objVar}) !== Object.prototype && !${ownFn}(${objVar})) return _FAIL;`,
      );
    }

    if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) return _FAIL;`);

    const preloadedIndex = plan.preloadedProp?.index ?? -1;
    for (const { index, prop } of plan.postProps) {
      const access = propAccess(objVar, prop.key);
      const keyJson = JSON.stringify(prop.key);
      const safe = isSafePlainKey(prop.key);
      const defaulted = hasPropertyDefault(prop.schema);
      const rawVar =
        index === preloadedIndex && preloadedVar !== undefined ? preloadedVar : ctx.v("_r");
      const loadLine =
        index === preloadedIndex && preloadedVar !== undefined
          ? null
          : `${ind}const ${rawVar} = ${access};`;

      if (mode === "decode" && defaulted) {
        if (safe) {
          out.push(
            `${ind}const ${rawVar} = ${plVar} || ${ctx.hasOwn(objVar, keyJson)} ? ${access} : undefined;`,
          );
        } else {
          const hasVar = ctx.v("_h");
          out.push(`${ind}const ${hasVar} = ${ctx.hasOwn(objVar, keyJson)};`);
          out.push(`${ind}const ${rawVar} = ${hasVar} ? ${access} : undefined;`);
        }
        const decoded = emitConvertNode(ctx, prop.schema, rawVar, out, ind, inLazy, mode);
        bindings[index] = { key: prop.key, valVar: decoded };
      } else if (!prop.optional || defaulted) {
        if (safe && !canAcceptUndefined(prop.schema, side)) {
          if (loadLine !== null) out.push(loadLine);
        } else if (safe) {
          out.push(
            `${ind}if (!(${plVar} ? ${keyJson} in ${objVar} : ${ctx.hasOwn(objVar, keyJson)})) return _FAIL;`,
          );
          if (loadLine !== null) out.push(loadLine);
        } else {
          out.push(`${ind}if (!${ctx.hasOwn(objVar, keyJson)}) return _FAIL;`);
          if (loadLine !== null) out.push(loadLine);
        }
        const dr = emitConvertNode(ctx, prop.schema, rawVar, out, ind, inLazy, mode);
        bindings[index] = { key: prop.key, valVar: dr };
      } else if (safe && !canAcceptUndefined(prop.schema, side)) {
        const hasVar = ctx.v("_h");
        const valVar = ctx.v("_opt");
        const r1 = ctx.v("_r");
        const r2 = ctx.v("_r");
        out.push(`${ind}let ${hasVar} = false;`);
        out.push(`${ind}let ${valVar}${ctx.tsTypes ? ": unknown" : ""};`);
        out.push(`${ind}const ${r1} = ${plVar} ? ${access} : undefined;`);
        out.push(
          `${ind}if (${r1} !== undefined || (${plVar} ? ${keyJson} in ${objVar} : ${ctx.hasOwn(objVar, keyJson)})) {`,
        );
        out.push(`${ind}  const ${r2} = ${plVar} ? ${r1} : ${access};`);
        const dr = emitConvertNode(ctx, prop.schema, r2, out, `${ind}  `, inLazy, mode);
        out.push(`${ind}  ${valVar} = ${dr};`);
        out.push(`${ind}  ${hasVar} = true;`);
        out.push(`${ind}}`);
        bindings[index] = { key: prop.key, valVar, hasVar, bit: 1 << presence.length };
        presence.push(hasVar);
      } else {
        const hasExpr = safe
          ? `(${plVar} ? ${keyJson} in ${objVar} : ${ctx.hasOwn(objVar, keyJson)})`
          : ctx.hasOwn(objVar, keyJson);
        const hasVar = ctx.v("_h");
        const valVar = ctx.v("_opt");
        out.push(`${ind}let ${hasVar} = false;`);
        out.push(`${ind}let ${valVar}${ctx.tsTypes ? ": unknown" : ""};`);
        out.push(`${ind}if (${hasExpr}) {`);
        const r1 = ctx.v("_r");
        out.push(`${ind}  const ${r1} = ${access};`);
        const dr = emitConvertNode(ctx, prop.schema, r1, out, `${ind}  `, inLazy, mode);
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
  const ksVar = needAllKeys ? ctx.v("_ek") : undefined;
  if (ksVar !== undefined) {
    out.push(`${ind}const ${ksVar} = Object.keys(${objVar});`);
    if (node.extraKeys === "reject") {
      emitRejectUnknown(ctx, node, ksVar, out, ind, "return _FAIL;");
    }
    if (node.minProps !== undefined) {
      out.push(`${ind}if (${ksVar}.length < ${node.minProps}) return _FAIL;`);
    }
    if (node.maxProps !== undefined) {
      out.push(`${ind}if (${ksVar}.length > ${node.maxProps}) return _FAIL;`);
    }
  }

  emitObjectBounds(ctx, node, objVar, out, ind, false, ksVar);
  const outVar = ctx.v("_out");
  // A callback may observe enumeration order. Emit fields in the same order
  // as the interpreter even when some keys are absent.
  const annotation = ctx.tsTypes ? ": Record<string, unknown>" : "";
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
          ? `${ctx.useHelper("setSafeProp")}(${outVar}, "__proto__", ${b.valVar})`
          : `${propAccess(outVar, b.key)} = ${b.valVar}`;
      out.push(`${ind}${guard}${put};`);
    }
  }

  if (node.extraKeys === "passthrough") {
    const iVar = ctx.v("_i");
    const kVar = ctx.v("_k");
    out.push(`${ind}  for (let ${iVar} = 0; ${iVar} < ${ksVar!}.length; ${iVar}++) {`);
    out.push(`${ind}    const ${kVar} = ${ksVar!}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
    out.push(
      `${ind}    if (!${ctx.hasOwn(outVar, kVar)}) ${ctx.useHelper("setSafeProp")}(${outVar}, ${kVar}, ${objVar}[${kVar}]);`,
    );
    out.push(`${ind}  }`);
    const shared = ctx.v("_shared");
    out.push(`${ind}const ${shared}=${ctx.useHelper("shareUnchanged")}(${objVar},${outVar});`);
    return shared;
  }

  return outVar;
}

function emitResidualObjectConvertSubFn(
  ctx: EmitContext,
  node: ObjectNode,
  skipKey: string,
  mode: ConvertMode,
): string {
  const cache = mode === "decode" ? ctx.decResidualCache : ctx.encResidualCache;
  const key = ctx.residualObjectKey(node, skipKey);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  ctx.usesFailSentinel = true;
  const id = ctx.fnName(mode === "decode" ? "decr" : "encr");
  cache.set(key, id);
  const inDepth = ctx.hasLazy;
  const bodyLines: string[] = [];
  const outExpr = emitObjectBody(
    ctx,
    node,
    "v",
    bodyLines,
    "  ",
    inDepth,
    mode,
    skipKey,
    false,
    isSafePlainKey(skipKey) ? [skipKey] : undefined,
  );
  bodyLines.push(`  return ${outExpr};`);
  const vName = findUsedIdentifiers(bodyLines, ["v"]).has("v") ? "v" : "_v";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const param = `${ctx.tsTypes ? `${vName}: _Obj` : vName}${depthParam}`;
  const ret = ctx.tsTypes ? ": unknown" : "";
  ctx.helperFns.push([`function ${id}(${param})${ret} {`, ...bodyLines, "}"].join("\n"));
  return id;
}

function emitUnionConvert(
  ctx: EmitContext,
  union: UnionNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  mode: ConvertMode,
): string {
  return emitUnionDispatch(ctx, union, expr, out, ind, inLazy, {
    mode,
    side: mode === "decode" ? "wire" : "domain",
    failStmt: "return _FAIL;",
    tablePrefix: mode === "decode" ? "dtd" : "dte",
    tableReturnType: "unknown",
    allowTrivialResidual: false,
    emitSubFn: (opt) => emitConvertSubFn(ctx, opt, mode),
    emitResidualSubFn: (objNode, skipKey) =>
      emitResidualObjectConvertSubFn(ctx, objNode, skipKey, mode),
    emitUniformBody: (firstNode, objVar, lines, bInd, lazy, skipKey, dk) =>
      emitObjectBody(ctx, firstNode, objVar, lines, bInd, lazy, mode, skipKey, true, [skipKey], dk),
  });
}
