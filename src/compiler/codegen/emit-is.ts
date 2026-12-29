import type { IRNode, ObjectNode, UnionNode } from "../../ir/ast.ts";
import { canAcceptUndefined, hasPropertyDefault, isSafePlainKey } from "../../ir/properties.ts";
import { objectHeaderGuard, type EmitContext } from "./context.ts";
import { emitRejectUnknown, planObjectLayout } from "./object-plan.ts";
import { emitPrimitiveIsCheck } from "./primitives.ts";
import { emitUnionDispatch } from "./union-dispatch.ts";
import { findUsedIdentifiers, propAccess } from "./utils.ts";

function emitLazyIs(ctx: EmitContext, id: string): string {
  return ctx.ensureLazyHelper(id, "is", (name, def) => emitIsFn(ctx, name, def, true));
}

export function emitIsFn(
  ctx: EmitContext,
  fnId: string,
  node: IRNode,
  isLazyDef = false,
  isSubFn = false,
): string {
  const inDepth = isLazyDef || (isSubFn && ctx.hasLazy);
  const bodyLines: string[] = [];
  if (isLazyDef) {
    bodyLines.push(`  if (_depth > ${ctx.maxDepth}) return false;`);
  }
  emitIsCheck(ctx, node, "v", bodyLines, "  ", inDepth, true);
  const vName = findUsedIdentifiers(bodyLines, ["v"]).has("v") ? "v" : "_v";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const param = `${ctx.tsTypes ? `${vName}: unknown` : vName}${depthParam}`;
  const ret = ctx.tsTypes ? ": boolean" : "";
  return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n");
}

export function emitIsSubFn(ctx: EmitContext, node: IRNode): string {
  if (node.kind === "lazy") return emitLazyIs(ctx, node.id);
  const key = ctx.nodeKey(node);
  const cached = ctx.isSubCache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName("is");
  ctx.isSubCache.set(key, id);
  ctx.helperFns.push(emitIsFn(ctx, id, node, false, true));
  return id;
}

export function emitIsCheck(
  ctx: EmitContext,
  node: IRNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  isTopOfFn = false,
  failStmt = "return false;",
): void {
  if (ctx.shouldOutline(node, isTopOfFn)) {
    const fn = emitIsSubFn(ctx, node);
    out.push(`${ind}if (!${fn}(${expr}${ctx.subDepthArg(node, inLazy)})) ${failStmt}`);
    return;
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
      emitPrimitiveIsCheck(ctx, node, expr, out, ind, failStmt);
      return;
    case "optional":
    case "default":
    case "catch":
    case "readonly":
      emitIsCheck(ctx, node.inner, expr, out, ind, inLazy, false, failStmt);
      return;
    case "nullable":
      out.push(`${ind}if (${expr} !== null) {`);
      emitIsCheck(ctx, node.inner, expr, out, `${ind}  `, inLazy, false, failStmt);
      out.push(`${ind}}`);
      return;
    case "undefinable":
      out.push(`${ind}if (${expr} !== undefined) {`);
      emitIsCheck(ctx, node.inner, expr, out, `${ind}  `, inLazy, false, failStmt);
      out.push(`${ind}}`);
      return;
    case "object": {
      out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) ${failStmt}`);
      const objVar = ctx.emitObjCast(expr, out, ind, "_o");
      emitObjectBodyIs(ctx, node, objVar, out, ind, inLazy, failStmt, undefined, true);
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
        const iVar = ctx.v("_i");
        const lenVar = ctx.v("_len");
        const itVar = ctx.v("_it");
        out.push(
          `${ind}for (let ${iVar} = 0, ${lenVar} = ${expr}.length; ${iVar} < ${lenVar}; ${iVar}++) {`,
        );
        out.push(`${ind}  const ${itVar}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
        emitIsCheck(ctx, node.item, itVar, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      }
      if (node.unique) {
        out.push(`${ind}if (!${ctx.useHelper("hasUniqueItems")}(${expr})) ${failStmt}`);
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
        const tv = ctx.v("_t");
        out.push(`${ind}const ${tv}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${i}];`);
        emitIsCheck(ctx, node.items[i]!, tv, out, ind, inLazy, false, failStmt);
      }
      if (node.rest !== undefined && node.rest.kind !== "unknown") {
        const iVar = ctx.v("_i");
        const lenVar = ctx.v("_len");
        const rv = ctx.v("_rt");
        out.push(
          `${ind}for (let ${iVar} = ${node.items.length}, ${lenVar} = ${expr}.length; ${iVar} < ${lenVar}; ${iVar}++) {`,
        );
        out.push(`${ind}  const ${rv}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}];`);
        emitIsCheck(ctx, node.rest, rv, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      }
      return;
    }
    case "record": {
      out.push(`${ind}${objectHeaderGuard(expr, failStmt)}`);
      if (node.plainObject) {
        const pVar = ctx.v("_rp");
        out.push(
          `${ind}const ${pVar}${ctx.tsTypes ? ": unknown" : ""} = Object.getPrototypeOf(${expr});`,
        );
        out.push(`${ind}if (${pVar} !== Object.prototype && ${pVar} !== null) ${failStmt}`);
      }
      const objVar = ctx.emitObjCast(expr, out, ind, "_rec");
      const keysVar = ctx.v("_ks");
      const iVar = ctx.v("_i");
      const kVar = ctx.v("_k");
      const rv = ctx.v("_rv");
      out.push(`${ind}const ${keysVar} = Object.keys(${objVar});`);
      if (node.minProps !== undefined) {
        out.push(`${ind}if (${keysVar}.length < ${node.minProps}) ${failStmt}`);
      }
      if (node.maxProps !== undefined) {
        out.push(`${ind}if (${keysVar}.length > ${node.maxProps}) ${failStmt}`);
      }
      out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${keysVar}.length; ${iVar}++) {`);
      out.push(`${ind}  const ${kVar} = ${keysVar}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
      emitIsCheck(ctx, node.key, kVar, out, `${ind}  `, inLazy, false, failStmt);
      out.push(`${ind}  const ${rv} = ${objVar}[${kVar}];`);
      emitIsCheck(ctx, node.value, rv, out, `${ind}  `, inLazy, false, failStmt);
      out.push(`${ind}}`);
      return;
    }
    case "map": {
      const conds = [`!${ctx.useHelper("isRealMap")}(${expr})`];
      if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
      if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
      out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
      const kVar = ctx.v("_mk");
      const vVar = ctx.v("_mv");
      out.push(`${ind}for (const [${kVar}, ${vVar}] of ${expr}.entries()) {`);
      emitIsCheck(ctx, node.key, kVar, out, `${ind}  `, inLazy, false, failStmt);
      emitIsCheck(ctx, node.value, vVar, out, `${ind}  `, inLazy, false, failStmt);
      out.push(`${ind}}`);
      return;
    }
    case "set": {
      const conds = [`!${ctx.useHelper("isRealSet")}(${expr})`];
      if (node.min !== undefined) conds.push(`${expr}.size < ${node.min}`);
      if (node.max !== undefined) conds.push(`${expr}.size > ${node.max}`);
      out.push(`${ind}if (${conds.join(" || ")}) ${failStmt}`);
      const itVar = ctx.v("_sv");
      out.push(`${ind}for (const ${itVar} of ${expr}.values()) {`);
      emitIsCheck(ctx, node.item, itVar, out, `${ind}  `, inLazy, false, failStmt);
      out.push(`${ind}}`);
      return;
    }
    case "instanceof": {
      const ctor = ctx.tsTypes
        ? `(${ctx.depExpr(node.ctor)} as unknown as abstract new (...a: never[]) => unknown)`
        : ctx.depExpr(node.ctor);
      out.push(`${ind}if (!(${expr} instanceof ${ctor})) ${failStmt}`);
      return;
    }
    case "union": {
      emitUnionIs(ctx, node, expr, out, ind, inLazy, failStmt);
      return;
    }
    case "xor": {
      const mc = ctx.v("_xc");
      out.push(`${ind}let ${mc} = 0;`);
      for (const opt of node.options) {
        const fn = emitIsSubFn(ctx, opt);
        out.push(
          `${ind}if (${fn}(${expr}${ctx.subDepthArg(opt, inLazy)}) && ++${mc} > 1) ${failStmt}`,
        );
      }
      out.push(`${ind}if (${mc} !== 1) ${failStmt}`);
      return;
    }
    case "conditional": {
      const condFn = emitIsSubFn(ctx, node.condition);
      const condCall = `${condFn}(${expr}${ctx.subDepthArg(node.condition, inLazy)})`;
      if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
        out.push(`${ind}if (${condCall}) {`);
        emitIsCheck(ctx, node.thenBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}} else {`);
        emitIsCheck(ctx, node.elseBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      } else if (node.thenBranch !== undefined) {
        out.push(`${ind}if (${condCall}) {`);
        emitIsCheck(ctx, node.thenBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      } else if (node.elseBranch !== undefined) {
        out.push(`${ind}if (!${condCall}) {`);
        emitIsCheck(ctx, node.elseBranch, expr, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      }
      return;
    }
    case "intersection": {
      emitIsCheck(ctx, node.left, expr, out, ind, inLazy, false, failStmt);
      if (ctx.tsTypes) {
        const rx = ctx.v("_ir");
        out.push(`${ind}const ${rx}: unknown = ${expr};`);
        emitIsCheck(ctx, node.right, rx, out, ind, inLazy, false, failStmt);
      } else {
        emitIsCheck(ctx, node.right, expr, out, ind, inLazy, false, failStmt);
      }
      return;
    }
    case "refine": {
      emitIsCheck(ctx, node.inner, expr, out, ind, inLazy, false, failStmt);
      out.push(
        `${ind}try { if (!${ctx.depExpr(node.check.fn)}.call(undefined, ${expr}${ctx.budgetArg(node, inLazy)})) ${failStmt} } catch { ${failStmt} }`,
      );
      return;
    }
    case "codec":
      emitIsCheck(ctx, node.domain, expr, out, ind, inLazy, false, failStmt);
      return;
    case "transform":
      emitIsCheck(ctx, node.output, expr, out, ind, inLazy, false, failStmt);
      return;
    case "lazy": {
      const fn = emitLazyIs(ctx, node.id);
      out.push(`${ind}if (!${fn}(${expr}${ctx.depthArg(inLazy)})) ${failStmt}`);
      return;
    }
    case "custom":
      out.push(
        `${ind}if (!${ctx.useHelper("testPredicate")}(${ctx.depExpr(node.predicate)}, ${expr})) ${failStmt}`,
      );
      return;
    default: {
      const _: never = node;
      void _;
    }
  }
}

function emitObjectBodyIs(
  ctx: EmitContext,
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
  const plan = planObjectLayout(node, "domain", skipKey, extraOwnKeys);

  if (!plan.hasSafeProps) {
    if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) ${failStmt}`);
    for (const { prop } of plan.activeProps) {
      const isReqDomain = !prop.optional || hasPropertyDefault(prop.schema);
      const pv = ctx.v("_p");
      const keyJson = JSON.stringify(prop.key);
      const access = propAccess(objVar, prop.key);

      if (isReqDomain) {
        out.push(`${ind}if (!${ctx.hasOwn(objVar, keyJson)}) ${failStmt}`);
        out.push(`${ind}const ${pv} = ${access};`);
        emitIsCheck(ctx, prop.schema, pv, out, ind, inLazy, false, failStmt);
      } else {
        const hasExpr = ctx.hasOwn(objVar, keyJson);
        out.push(`${ind}if (${hasExpr}) {`);
        out.push(`${ind}  const ${pv} = ${access};`);
        emitIsCheck(ctx, prop.schema, pv, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      }
    }
  } else {
    let preloadedVar: string | undefined;
    if (plan.preloadedProp !== undefined) {
      preloadedVar = ctx.v("_p");
      out.push(`${ind}const ${preloadedVar} = ${propAccess(objVar, plan.preloadedProp.prop.key)};`);
    }

    for (const { prop } of plan.preReqCheap) {
      const pv = ctx.v("_p");
      out.push(`${ind}const ${pv} = ${propAccess(objVar, prop.key)};`);
      emitIsCheck(ctx, prop.schema, pv, out, ind, inLazy, false, failStmt);
    }

    let plVar = "";
    if (plan.needsPlainVar) {
      plVar = ctx.v("_pl");
      out.push(`${ind}const ${plVar} = Object.getPrototypeOf(${objVar}) === Object.prototype;`);
      if (plan.ownReqKeys.length > 0) {
        const ownFn = ctx.emitOwnCheckFn(plan.ownReqKeys);
        out.push(`${ind}if (!${plVar} && !${ownFn}(${objVar})) ${failStmt}`);
      }
    } else if (plan.ownReqKeys.length > 0) {
      const ownFn = ctx.emitOwnCheckFn(plan.ownReqKeys);
      out.push(
        `${ind}if (Object.getPrototypeOf(${objVar}) !== Object.prototype && !${ownFn}(${objVar})) ${failStmt}`,
      );
    }

    if (checkArray) out.push(`${ind}if (Array.isArray(${objVar})) ${failStmt}`);

    const preloadedIndex = plan.preloadedProp?.index ?? -1;
    for (const { index, prop } of plan.postProps) {
      const isReqDomain = !prop.optional || hasPropertyDefault(prop.schema);
      const safe = isSafePlainKey(prop.key);
      const keyJson = JSON.stringify(prop.key);
      const access = propAccess(objVar, prop.key);
      const pv =
        index === preloadedIndex && preloadedVar !== undefined ? preloadedVar : ctx.v("_p");
      const loadLine =
        index === preloadedIndex && preloadedVar !== undefined
          ? null
          : `${ind}const ${pv} = ${access};`;

      if (isReqDomain) {
        if (safe && !canAcceptUndefined(prop.schema, "domain")) {
          if (loadLine !== null) out.push(loadLine);
          emitIsCheck(ctx, prop.schema, pv, out, ind, inLazy, false, failStmt);
        } else if (safe) {
          out.push(
            `${ind}if (!(${plVar} ? ${keyJson} in ${objVar} : ${ctx.hasOwn(objVar, keyJson)})) ${failStmt}`,
          );
          if (loadLine !== null) out.push(loadLine);
          emitIsCheck(ctx, prop.schema, pv, out, ind, inLazy, false, failStmt);
        } else {
          out.push(`${ind}if (!${ctx.hasOwn(objVar, keyJson)}) ${failStmt}`);
          if (loadLine !== null) out.push(loadLine);
          emitIsCheck(ctx, prop.schema, pv, out, ind, inLazy, false, failStmt);
        }
      } else if (safe && !canAcceptUndefined(prop.schema, "domain")) {
        const r1 = ctx.v("_r");
        out.push(`${ind}const ${r1} = ${plVar} ? ${access} : undefined;`);
        out.push(
          `${ind}if (${r1} !== undefined || (${plVar} ? ${keyJson} in ${objVar} : ${ctx.hasOwn(objVar, keyJson)})) {`,
        );
        out.push(`${ind}  const ${pv} = ${plVar} ? ${r1} : ${access};`);
        emitIsCheck(ctx, prop.schema, pv, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      } else {
        const hasExpr = safe
          ? `(${plVar} ? ${keyJson} in ${objVar} : ${ctx.hasOwn(objVar, keyJson)})`
          : ctx.hasOwn(objVar, keyJson);
        out.push(`${ind}if (${hasExpr}) {`);
        out.push(`${ind}  const ${pv} = ${access};`);
        emitIsCheck(ctx, prop.schema, pv, out, `${ind}  `, inLazy, false, failStmt);
        out.push(`${ind}}`);
      }
    }
  }

  if (node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined) {
    const kl = ctx.v("_kl");
    const keys = ctx.v("_keys");
    out.push(`${ind}const ${keys}=Object.keys(${objVar});`);
    if (node.minProps !== undefined || node.maxProps !== undefined) {
      out.push(`${ind}const ${kl}=${keys}.length;`);
    }
    if (node.extraKeys === "reject") emitRejectUnknown(ctx, node, keys, out, ind, failStmt);
    if (node.minProps !== undefined) out.push(`${ind}if (${kl} < ${node.minProps}) ${failStmt}`);
    if (node.maxProps !== undefined) out.push(`${ind}if (${kl} > ${node.maxProps}) ${failStmt}`);
  }
}

function emitResidualObjectIsSubFn(ctx: EmitContext, node: ObjectNode, skipKey: string): string {
  const key = ctx.residualObjectKey(node, skipKey);
  const cached = ctx.isResidualCache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName("isr");
  ctx.isResidualCache.set(key, id);
  const inDepth = ctx.hasLazy;
  const bodyLines: string[] = [];
  emitObjectBodyIs(
    ctx,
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
  const vName = findUsedIdentifiers(bodyLines, ["v"]).has("v") ? "v" : "_v";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const param = `${ctx.tsTypes ? `${vName}: _Obj` : vName}${depthParam}`;
  const ret = ctx.tsTypes ? ": boolean" : "";
  ctx.helperFns.push(
    [`function ${id}(${param})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n"),
  );
  return id;
}

function emitUnionIs(
  ctx: EmitContext,
  union: UnionNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  failStmt = "return false;",
): void {
  emitUnionDispatch(ctx, union, expr, out, ind, inLazy, {
    mode: "is",
    side: "domain",
    failStmt,
    tablePrefix: "dt",
    tableReturnType: "boolean",
    allowTrivialResidual: true,
    emitSubFn: (opt) => emitIsSubFn(ctx, opt),
    emitResidualSubFn: (objNode, skipKey) => emitResidualObjectIsSubFn(ctx, objNode, skipKey),
    emitUniformBody: (firstNode, objVar, lines, bInd, lazy, skipKey) => {
      emitObjectBodyIs(ctx, firstNode, objVar, lines, bInd, lazy, failStmt, skipKey, true, [
        skipKey,
      ]);
      return undefined;
    },
  });
}
