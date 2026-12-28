import type { IRNode, LiteralValue, ObjectNode, UnionNode } from "../../ir/ast.ts";
import { objectBranch } from "../../ir/discriminator.ts";
import { isSafePlainKey } from "../../ir/properties.ts";
import {
  synthesizeUnionDispatch,
  type ObjectDecisionPlan,
  type RootTypeTag,
} from "../mid/decision-tree.ts";
import { objectHeaderGuard, type EmitContext } from "./context.ts";
import { objLiteralKey, propAccess, serializeLiteral } from "./utils.ts";

export interface UnionDispatchStrategy {
  readonly mode: "is" | "decode" | "encode";
  readonly side: "wire" | "domain";
  readonly failStmt: string;
  readonly tablePrefix: "dt" | "dtd" | "dte";
  readonly tableReturnType: "boolean" | "unknown";
  readonly allowTrivialResidual: boolean;
  readonly emitSubFn: (node: IRNode) => string;
  readonly emitResidualSubFn: (node: ObjectNode, skipKey: string) => string;
  readonly emitUniformBody: (
    node: ObjectNode,
    objVar: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    skipKey: string,
    skipKeyVal: string,
  ) => string | undefined;
}

type BranchCall = { readonly fn: string; readonly arg: string };
type GetBranchCall = (idx: number) => BranchCall;

const PRIM_TAGS: readonly RootTypeTag[] = ["string", "number", "boolean", "bigint", "undefined"];

function emitBranchGroup(
  indices: readonly number[] | undefined,
  expr: string,
  getBranchCall: GetBranchCall,
  targetVar: string,
  out: string[],
  ind: string,
  isBool: boolean,
): void {
  if (indices === undefined || indices.length === 0) return;
  if (isBool) {
    const checks = indices.map((idx) => {
      const b = getBranchCall(idx);
      return `${b.fn}(${expr}${b.arg})`;
    });
    out.push(`${ind}${targetVar} = ${checks.join(" || ")};`);
    return;
  }
  for (let i = 0; i < indices.length; i++) {
    const b = getBranchCall(indices[i]!);
    if (i === 0) out.push(`${ind}${targetVar} = ${b.fn}(${expr}${b.arg});`);
    else out.push(`${ind}if (${targetVar} === _FAIL) ${targetVar} = ${b.fn}(${expr}${b.arg});`);
  }
}

function tryEmitUniformDiscriminated(
  ctx: EmitContext,
  plan: Extract<ObjectDecisionPlan, { kind: "discriminated" }>,
  options: readonly IRNode[],
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  strategy: UnionDispatchStrategy,
): { readonly matched: true; readonly result: string } | { readonly matched: false } {
  if (plan.cases.length === 0) return { matched: false };
  let firstNode: ObjectNode | undefined;
  let firstKey: string | undefined;
  const allStrings = plan.cases.every((c) => typeof c.value === "string");
  for (const c of plan.cases) {
    const objNode = objectBranch(options[c.branchIndex]!);
    if (objNode === undefined) return { matched: false };
    const rk = ctx.residualObjectKey(objNode, plan.key);
    if (firstKey === undefined) {
      firstKey = rk;
      firstNode = objNode;
    } else if (rk !== firstKey) {
      return { matched: false };
    }
  }
  if (firstNode === undefined) return { matched: false };

  out.push(`${ind}if (typeof ${expr} !== "object" || ${expr} === null) ${strategy.failStmt}`);
  const objVar = ctx.emitObjCast(expr, out, ind, "_uo");
  const dk = ctx.v("_dk");
  out.push(`${ind}const ${dk} = ${propAccess(objVar, plan.key)};`);
  if (ctx.targetEngine === "v8" && allStrings && plan.cases.length > 4) {
    const tbl = ctx.emitTagSet(plan.cases.map((c) => String(c.value)));
    out.push(`${ind}if (typeof ${dk} !== "string" || ${tbl}[${dk}] !== 1) ${strategy.failStmt}`);
  } else if (plan.cases.length > 4) {
    out.push(`${ind}switch (${dk}) {`);
    for (const c of plan.cases) out.push(`${ind}  case ${serializeLiteral(c.value)}:`);
    out.push(`${ind}    break;`);
    out.push(`${ind}  default: ${strategy.failStmt}`);
    out.push(`${ind}}`);
  } else {
    const cond = plan.cases.map((c) => `${dk} !== ${serializeLiteral(c.value)}`).join(" && ");
    out.push(`${ind}if (${cond}) ${strategy.failStmt}`);
  }
  const result = strategy.emitUniformBody(firstNode, objVar, out, ind, inLazy, plan.key, dk);
  return { matched: true, result: result ?? "" };
}

function emitObjectDecision(
  ctx: EmitContext,
  plan: ObjectDecisionPlan,
  options: readonly IRNode[],
  objVar: string,
  getBranchCall: GetBranchCall,
  targetVar: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  strategy: UnionDispatchStrategy,
): void {
  const isBool = strategy.mode === "is";
  switch (plan.kind) {
    case "discriminated": {
      const keyExpr = propAccess(objVar, plan.key);
      const keyJson = JSON.stringify(plan.key);
      const dArg = ctx.hasLazy && inLazy ? ", _depth" : "";

      // Resolve each case to a deduplicated residual object check (header + discriminant already known).
      const resolvedCases: { readonly value: LiteralValue; readonly fn: string | null }[] = [];
      let canUseResidual = true;
      for (const c of plan.cases) {
        const objNode = objectBranch(options[c.branchIndex]!);
        if (objNode === undefined) {
          canUseResidual = false;
          break;
        }
        const isTrivial =
          strategy.allowTrivialResidual &&
          objNode.props.length === 1 &&
          objNode.extraKeys !== "reject" &&
          objNode.minProps === undefined &&
          objNode.maxProps === undefined;
        resolvedCases.push({
          value: c.value,
          fn: isTrivial ? null : strategy.emitResidualSubFn(objNode, plan.key),
        });
      }

      if (canUseResidual) {
        const safeKey = isSafePlainKey(plan.key);
        const allStrings = resolvedCases.every((c) => typeof c.value === "string");
        const allNonTrivial = resolvedCases.every((c) => c.fn !== null);
        const innerInd = `${ind}  `;

        if (ctx.targetEngine === "v8" && allStrings && allNonTrivial && resolvedCases.length > 8) {
          const tblName = ctx.fnName(strategy.tablePrefix);
          const entries = resolvedCases.map((c) => `  ${objLiteralKey(String(c.value))}: ${c.fn!}`);
          const fnSig = ctx.hasLazy
            ? `(v: _Obj, _depth?: number) => ${strategy.tableReturnType}`
            : `(v: _Obj) => ${strategy.tableReturnType}`;
          const tblDecl = ctx.tsTypes
            ? `const ${tblName}: Record<string, ${fnSig}> = Object.assign(Object.create(null) as Record<string, ${fnSig}>, {\n${entries.join(",\n")}\n});`
            : `const ${tblName} = Object.assign(Object.create(null), {\n${entries.join(",\n")}\n});`;
          ctx.constDecls.push(tblDecl);
          const dk = ctx.v("_dk");
          const df = ctx.v("_df");
          if (!safeKey) out.push(`${ind}if (${ctx.hasOwn(objVar, keyJson)}) {`);
          const bInd = safeKey ? ind : innerInd;
          out.push(`${bInd}const ${dk} = ${keyExpr};`);
          out.push(`${bInd}if (typeof ${dk} === "string") {`);
          out.push(`${bInd}  const ${df} = ${tblName}[${dk}];`);
          out.push(`${bInd}  if (${df} !== undefined) ${targetVar} = ${df}(${objVar}${dArg});`);
          out.push(`${bInd}}`);
          if (!safeKey) out.push(`${ind}}`);
          return;
        }

        const needOwnGuard = !safeKey || !allNonTrivial;
        if (needOwnGuard) out.push(`${ind}if (${ctx.hasOwn(objVar, keyJson)}) {`);
        const bInd = needOwnGuard ? innerInd : ind;

        // Group fallthrough cases with identical residual fn for minimal code size.
        const groups = new Map<string, LiteralValue[]>();
        for (const c of resolvedCases) {
          const target = c.fn === null ? "__TRUE__" : `${c.fn}(${objVar}${dArg})`;
          const list = groups.get(target) ?? [];
          list.push(c.value);
          groups.set(target, list);
        }
        out.push(`${bInd}switch (${keyExpr}) {`);
        for (const [target, vals] of groups) {
          for (const val of vals) {
            out.push(`${bInd}  case ${serializeLiteral(val)}:`);
          }
          out.push(`${bInd}    ${targetVar} = ${target === "__TRUE__" ? "true" : target};`);
          out.push(`${bInd}    break;`);
        }
        out.push(`${bInd}}`);
        if (needOwnGuard) out.push(`${ind}}`);
        return;
      }

      // Fallback for non-plain-object branches (e.g. lazy): original branch calls
      out.push(`${ind}switch (${keyExpr}) {`);
      for (const c of plan.cases) {
        const b = getBranchCall(c.branchIndex);
        out.push(`${ind}  case ${serializeLiteral(c.value)}:`);
        out.push(`${ind}    ${targetVar} = ${b.fn}(${objVar}${b.arg});`);
        out.push(`${ind}    break;`);
      }
      out.push(`${ind}}`);
      return;
    }
    case "key-type": {
      const kv = ctx.v("_kt");
      out.push(`${ind}const ${kv} = ${propAccess(objVar, plan.key)};`);
      const nullBucket = plan.buckets.find((b) => b.tag === "null");
      const arrBucket = plan.buckets.find((b) => b.tag === "array");
      const otherBuckets = plan.buckets.filter((b) => b.tag !== "null" && b.tag !== "array");
      let opened = false;
      if (nullBucket !== undefined) {
        out.push(`${ind}if (${kv} === null) {`);
        emitObjectDecision(
          ctx,
          nullBucket.plan,
          options,
          objVar,
          getBranchCall,
          targetVar,
          out,
          `${ind}  `,
          inLazy,
          strategy,
        );
        opened = true;
      }
      if (arrBucket !== undefined) {
        out.push(`${ind}${opened ? "} else " : ""}if (Array.isArray(${kv})) {`);
        emitObjectDecision(
          ctx,
          arrBucket.plan,
          options,
          objVar,
          getBranchCall,
          targetVar,
          out,
          `${ind}  `,
          inLazy,
          strategy,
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
          emitObjectDecision(
            ctx,
            b.plan,
            options,
            objVar,
            getBranchCall,
            targetVar,
            out,
            `${swInd}    `,
            inLazy,
            strategy,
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
      emitBranchGroup(plan.branchIndices, objVar, getBranchCall, targetVar, out, ind, isBool);
      return;
  }
}

/**
 * Unified decision-tree union dispatcher shared across `is`, `decode`, and `encode`.
 * Returns `""` for `is` mode or the result binding variable name for `decode`/`encode`.
 */
export function emitUnionDispatch(
  ctx: EmitContext,
  union: UnionNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  strategy: UnionDispatchStrategy,
): string {
  const { options } = union;
  const plan = synthesizeUnionDispatch(union, strategy.side);
  const isBool = strategy.mode === "is";
  const branchCallCache = new Map<number, BranchCall>();
  const getBranchCall: GetBranchCall = (idx) => {
    let cached = branchCallCache.get(idx);
    if (cached === undefined) {
      const opt = options[idx]!;
      cached = { fn: strategy.emitSubFn(opt), arg: ctx.subDepthArg(opt, inLazy) };
      branchCallCache.set(idx, cached);
    }
    return cached;
  };

  if (plan.catchAllIndices.length > 0) {
    if (isBool) {
      const checks = options.map((_, idx) => {
        const b = getBranchCall(idx);
        return `${b.fn}(${expr}${b.arg})`;
      });
      out.push(`${ind}if (!(${checks.join(" || ")})) ${strategy.failStmt}`);
      return "";
    }
    const resVar = ctx.v("_ur");
    out.push(`${ind}let ${resVar}${ctx.tsTypes ? ": unknown" : ""} = _FAIL;`);
    for (let i = 0; i < options.length; i++) {
      const b = getBranchCall(i);
      out.push(`${ind}if (${resVar} === _FAIL) ${resVar} = ${b.fn}(${expr}${b.arg});`);
    }
    out.push(`${ind}if (${resVar} === _FAIL) ${strategy.failStmt}`);
    return resVar;
  }

  if (plan.byType.size === 1 && plan.byType.has("object") && plan.objectPlan !== undefined) {
    if (plan.objectPlan.kind === "discriminated" && isSafePlainKey(plan.objectPlan.key)) {
      const uniform = tryEmitUniformDiscriminated(
        ctx,
        plan.objectPlan,
        options,
        expr,
        out,
        ind,
        inLazy,
        strategy,
      );
      if (uniform.matched) return uniform.result;
    }
    out.push(`${ind}${objectHeaderGuard(expr, strategy.failStmt)}`);
    const objVar = ctx.emitObjCast(expr, out, ind, "_uo");
    if (isBool) {
      if (plan.objectPlan.kind === "linear") {
        const checks = plan.objectPlan.branchIndices.map((idx) => {
          const b = getBranchCall(idx);
          return `${b.fn}(${objVar}${b.arg})`;
        });
        out.push(`${ind}if (!(${checks.join(" || ")})) ${strategy.failStmt}`);
        return "";
      }
      const matched = ctx.v("_ok");
      out.push(`${ind}let ${matched}${ctx.tsTypes ? ": boolean" : ""} = false;`);
      emitObjectDecision(
        ctx,
        plan.objectPlan,
        options,
        objVar,
        getBranchCall,
        matched,
        out,
        ind,
        inLazy,
        strategy,
      );
      out.push(`${ind}if (!${matched}) ${strategy.failStmt}`);
      return "";
    }
    const ex = plan.objectPlan.kind === "linear" && plan.objectPlan.branchIndices.length > 0;
    const localRes = ctx.v("_ur");
    out.push(`${ind}let ${localRes}${ctx.tsTypes ? ": unknown" : ""}${ex ? "" : " = _FAIL"};`);
    emitObjectDecision(
      ctx,
      plan.objectPlan,
      options,
      objVar,
      getBranchCall,
      localRes,
      out,
      ind,
      inLazy,
      strategy,
    );
    out.push(`${ind}if (${localRes} === _FAIL) ${strategy.failStmt}`);
    return localRes;
  }

  const targetVar = isBool ? ctx.v("_uok") : ctx.v("_ur");
  if (isBool) {
    out.push(`${ind}let ${targetVar} = false;`);
  } else {
    out.push(`${ind}let ${targetVar}${ctx.tsTypes ? ": unknown" : ""} = _FAIL;`);
  }
  const nullGroup = plan.byType.get("null");
  const arrGroup = plan.byType.get("array");
  const activePrimTags = PRIM_TAGS.filter((t) => (plan.byType.get(t)?.length ?? 0) > 0);
  const objIndices = plan.byType.get("object");
  const hasSwitch =
    activePrimTags.length > 0 || (objIndices !== undefined && objIndices.length > 0);

  let openedIf = false;
  if (nullGroup !== undefined && nullGroup.length > 0) {
    out.push(`${ind}if (${expr} === null) {`);
    emitBranchGroup(nullGroup, expr, getBranchCall, targetVar, out, `${ind}  `, isBool);
    openedIf = true;
  } else if (hasSwitch || (arrGroup !== undefined && arrGroup.length > 0)) {
    out.push(`${ind}if (${expr} === null) { ${strategy.failStmt}`);
    openedIf = true;
  }
  if (arrGroup !== undefined && arrGroup.length > 0) {
    out.push(`${ind}${openedIf ? "} else " : ""}if (Array.isArray(${expr})) {`);
    emitBranchGroup(arrGroup, expr, getBranchCall, targetVar, out, `${ind}  `, isBool);
    openedIf = true;
  } else if (objIndices !== undefined && objIndices.length > 0) {
    out.push(
      `${ind}${openedIf ? "} else " : ""}if (Array.isArray(${expr})) { ${strategy.failStmt}`,
    );
    openedIf = true;
  }
  if (hasSwitch) {
    const subInd = openedIf ? `${ind}  ` : ind;
    if (openedIf) out.push(`${ind}} else {`);
    out.push(`${subInd}switch (typeof ${expr}) {`);
    for (const tag of activePrimTags) {
      out.push(`${subInd}  case "${tag}":`);
      emitBranchGroup(
        plan.byType.get(tag),
        expr,
        getBranchCall,
        targetVar,
        out,
        `${subInd}    `,
        isBool,
      );
      out.push(`${subInd}    break;`);
    }
    if (objIndices !== undefined && objIndices.length > 0) {
      out.push(`${subInd}  case "object": {`);
      if (plan.objectPlan !== undefined) {
        const objVar = ctx.emitObjCast(expr, out, `${subInd}    `, "_uo");
        emitObjectDecision(
          ctx,
          plan.objectPlan,
          options,
          objVar,
          getBranchCall,
          targetVar,
          out,
          `${subInd}    `,
          inLazy,
          strategy,
        );
      } else {
        emitBranchGroup(objIndices, expr, getBranchCall, targetVar, out, `${subInd}    `, isBool);
      }
      out.push(`${subInd}    break;`);
      out.push(`${subInd}  }`);
    }
    out.push(`${subInd}}`);
  }
  if (openedIf) out.push(`${ind}}`);
  if (isBool) {
    out.push(`${ind}if (!${targetVar}) ${strategy.failStmt}`);
    return "";
  }
  out.push(`${ind}if (${targetVar} === _FAIL) ${strategy.failStmt}`);
  return targetVar;
}
