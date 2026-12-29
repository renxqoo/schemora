import type { IRNode, LiteralValue, ObjectNode } from "../../ir/ast.ts";
import { objectBranch, unionDiscriminator } from "../../ir/discriminator.ts";
import {
  canAcceptUndefined,
  fieldMessage,
  hasPropertyDefault,
  isGuaranteedStringOutput,
  isNodePureIdentity,
  isSafePlainKey,
  needsProjectedObjectBounds,
} from "../../ir/properties.ts";
import { walkNodes } from "../../ir/traverse.ts";
import { emitBuiltinCodecWireCheck, emitBuiltinDecode, emitBuiltinEncode } from "./builtins.ts";
import { ISSUE_TYPE, objectHeaderGuard, type EmitContext } from "./context.ts";
import { emitConvertSubFn } from "./emit-convert.ts";
import { emitIsSubFn } from "./emit-is.ts";
import { emitObjectBounds } from "./object-plan.ts";
import {
  emitFastLeafPassExpr,
  emitFormatCondition,
  type PrimitiveCheckNode,
} from "./primitives.ts";
import { findUsedIdentifiers, propAccess, serializeLiteral } from "./utils.ts";

export type ColdMode = "decode" | "encode" | "domain";

type ContainerNode = Extract<
  IRNode,
  { kind: "object" | "array" | "tuple" | "record" | "map" | "set" }
>;
type CombinatorNode = Exclude<IRNode, PrimitiveCheckNode | ContainerNode>;

function coldTag(mode: ColdMode): "cold" | "coldEnc" | "coldDom" {
  return mode === "decode" ? "cold" : mode === "encode" ? "coldEnc" : "coldDom";
}

function coldResidualTag(mode: ColdMode): "coldr" | "coldEncr" | "coldDomr" {
  return mode === "decode" ? "coldr" : mode === "encode" ? "coldEncr" : "coldDomr";
}

export function hasDistinctEncodeCold(
  node: IRNode,
  lazyDefs: ReadonlyMap<string, IRNode>,
): boolean {
  return walkNodes(
    node,
    (n) =>
      n.kind === "codec" ||
      n.kind === "transform" ||
      n.kind === "default" ||
      n.kind === "catch" ||
      n.kind === "refine" ||
      (n.kind === "conditional" && hasDistinctDomainCold(n.condition, lazyDefs)),
    lazyDefs,
  );
}

function isTotalBuiltinCodec(node: IRNode): boolean {
  return node.kind === "codec" && node.builtin !== undefined && node.builtin !== "jsonString";
}

/**
 * Returns true when `"domain"` cold diagnostics (mirroring `is` for `validateStringify`)
 * can diverge from `"encode"` cold diagnostics (e.g. custom/jsonString `codec`, `transform`,
 * projected object bounds, unique array conversion, intersection merge, or record/map/set
 * key collisions). The 12 total builtin codecs never fail wire encoding for a valid domain.
 */
export function hasDistinctDomainCold(
  node: IRNode,
  lazyDefs: ReadonlyMap<string, IRNode>,
): boolean {
  return walkNodes(
    node,
    (n) =>
      (n.kind === "codec" && !isTotalBuiltinCodec(n)) ||
      n.kind === "transform" ||
      (n.kind === "object" && needsProjectedObjectBounds(n)) ||
      (n.kind === "array" && n.unique && !isNodePureIdentity(n.item, lazyDefs, "encode")) ||
      (n.kind === "intersection" &&
        (!isNodePureIdentity(n.left, lazyDefs, "encode") ||
          !isNodePureIdentity(n.right, lazyDefs, "encode"))) ||
      (n.kind === "record" && !isNodePureIdentity(n.key, lazyDefs, "encode")) ||
      ((n.kind === "map" || n.kind === "set") &&
        n.min !== undefined &&
        n.min > 1 &&
        !isNodePureIdentity(n.kind === "set" ? n.item : n.key, lazyDefs, "encode")),
    lazyDefs,
  );
}

function emitLazyCold(ctx: EmitContext, id: string, mode: ColdMode): string {
  return ctx.ensureLazyHelper(id, coldTag(mode), (name, def) =>
    emitColdFn(ctx, name, def, mode, true),
  );
}

export function emitColdFn(
  ctx: EmitContext,
  fnId: string,
  node: IRNode,
  mode: ColdMode,
  isLazyDef = false,
  isSubFn = false,
): string {
  const inDepth = isLazyDef || (isSubFn && ctx.hasLazy);
  const bodyLines: string[] = [];
  if (isLazyDef) {
    bodyLines.push(
      `  if (_depth > ${ctx.maxDepth}) { issues.push({ path: [...path], code: "too_big", message: "max depth (${ctx.maxDepth}) exceeded" }); return false; }`,
    );
  }
  emitColdNode(ctx, node, "v", bodyLines, "  ", mode, inDepth);
  const used = findUsedIdentifiers(bodyLines, ["v", "path", "issues"]);
  const vName = used.has("v") ? "v" : "_v";
  const pName = used.has("path") ? "path" : "_path";
  const iName = used.has("issues") ? "issues" : "_issues";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const params = ctx.tsTypes
    ? `${vName}: unknown, ${pName}: (string | number)[], ${iName}: ${ISSUE_TYPE}[]${depthParam}`
    : `${vName}, ${pName}, ${iName}${depthParam}`;
  const ret = ctx.tsTypes ? ": boolean" : "";
  return [`function ${fnId}(${params})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n");
}

function emitColdSubFn(ctx: EmitContext, node: IRNode, mode: ColdMode): string {
  if (mode === "domain" && !ctx.hasLazy && !hasDistinctDomainCold(node, ctx.analyzed.lazyDefs)) {
    if (ctx.includeDecode && !hasDistinctEncodeCold(node, ctx.analyzed.lazyDefs)) {
      mode = "decode";
    } else if (ctx.includeEncode && ctx.analyzed.isEncodable) {
      mode = "encode";
    }
  } else if (
    mode === "encode" &&
    ctx.includeDecode &&
    !ctx.hasLazy &&
    !hasDistinctEncodeCold(node, ctx.analyzed.lazyDefs)
  ) {
    mode = "decode";
  }
  const tag = coldTag(mode);
  if (node.kind === "lazy") return emitLazyCold(ctx, node.id, mode);
  const key = `${mode}:${ctx.nodeKey(node)}`;
  const cached = ctx.coldSubCache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName(tag);
  ctx.coldSubCache.set(key, id);
  ctx.helperFns.push(emitColdFn(ctx, id, node, mode, false, true));
  return id;
}

function canFastSkipCold(ctx: EmitContext, node: IRNode, mode: ColdMode): boolean {
  // A domain guard cannot prove successful conversion of a container.
  // Skip replay only for identity checks without user code or recursion.
  const idMode: "decode" | "encode" = mode === "decode" ? "decode" : "encode";
  return (
    isNodePureIdentity(node, ctx.analyzed.lazyDefs, idMode) &&
    !walkNodes(
      node,
      (n) =>
        n.kind === "refine" || n.kind === "custom" || n.kind === "lazy" || n.kind === "instanceof",
      ctx.analyzed.lazyDefs,
      idMode,
    )
  );
}

function emitObjectBodyCold(
  ctx: EmitContext,
  node: ObjectNode,
  objVar: string,
  out: string[],
  ind: string,
  mode: ColdMode,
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
  const okVar = ctx.v("_ok");
  out.push(`${ind}let ${okVar} = true;`);
  if (props.length >= 10 && !ctx.hasLazy && !props.some((p) => hasPropertyDefault(p.schema))) {
    const psVar = ctx.v("_ps");
    const iVar = ctx.v("_i");
    const eVar = ctx.v("_e");
    const entries = props.map((prop) => {
      const subFn = emitColdSubFn(ctx, prop.schema, mode);
      const isReq =
        mode !== "decode" ? !prop.optional || hasPropertyDefault(prop.schema) : !prop.optional;
      const msg = fieldMessage(prop.schema);
      return `[${JSON.stringify(prop.key)}, ${subFn}, ${isReq ? "true" : "false"}${msg === undefined ? "" : ", " + JSON.stringify(msg)}]`;
    });
    const psType = ctx.tsTypes
      ? `: readonly (readonly [string, (val: unknown, p: (string | number)[], i: ${ISSUE_TYPE}[]) => boolean, boolean,string?])[]`
      : "";
    out.push(`${ind}const ${psVar}${psType} = [${entries.join(", ")}];`);
    out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${psVar}.length; ${iVar}++) {`);
    out.push(`${ind}  const ${eVar} = ${psVar}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
    out.push(`${ind}  if (${ctx.hasOwn(objVar, `${eVar}[0]`)}) {`);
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
        !canFastSkipCold(ctx, prop.schema, mode)
      ) {
        return null;
      }
      return prop;
    });
    const firstFastIdx = fastSkipInfo.findIndex((x) => x !== null);
    let plVar = "";
    let firstFv = "";
    if (firstFastIdx !== -1) {
      firstFv = ctx.v("_fv");
      out.push(`${ind}const ${firstFv} = ${propAccess(objVar, props[firstFastIdx]!.key)};`);
      plVar = ctx.v("_pl");
      out.push(`${ind}const ${plVar} = Object.getPrototypeOf(${objVar}) === Object.prototype;`);
    }

    for (let pi = 0; pi < props.length; pi++) {
      const prop = props[pi]!;
      const keyJson = JSON.stringify(prop.key);
      const subFn = emitColdSubFn(ctx, prop.schema, mode);
      const isReq =
        mode !== "decode" ? !prop.optional || hasPropertyDefault(prop.schema) : !prop.optional;
      const applyDefault = mode === "decode" && hasPropertyDefault(prop.schema);
      const present = ctx.hasOwn(objVar, keyJson);
      const raw = propAccess(objVar, prop.key);
      const value = applyDefault ? `${present} ? ${raw} : undefined` : raw;

      if (fastSkipInfo[pi] !== null) {
        const fv = pi === firstFastIdx ? firstFv : ctx.v("_fv");
        if (pi !== firstFastIdx) out.push(`${ind}const ${fv} = ${raw};`);
        let passExpr = emitFastLeafPassExpr(ctx, prop.schema, fv);
        if (passExpr === null) {
          const isFn = emitIsSubFn(ctx, prop.schema);
          passExpr = `${isFn}(${fv}${ctx.subDepthArg(prop.schema, inLazy)})`;
        }
        const skipCond = isReq
          ? `${plVar} && ${passExpr}`
          : `${plVar} && (${fv} === undefined ? !(${keyJson} in ${objVar}) : (${passExpr}))`;
        out.push(`${ind}if (!(${skipCond})) {`);
        out.push(`${ind}  if (${plVar} ? ${keyJson} in ${objVar} : ${present}) {`);
        out.push(`${ind}    path.push(${keyJson});`);
        out.push(
          `${ind}    if (!${subFn}(${fv}, path, issues${ctx.subDepthArg(prop.schema, inLazy)})) ${okVar} = false;`,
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
        `${ind}  if (!${subFn}(${value}, path, issues${ctx.subDepthArg(prop.schema, inLazy)})) ${okVar} = false;`,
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
  let ks: string | undefined;
  if (node.extraKeys === "reject" || node.minProps !== undefined || node.maxProps !== undefined) {
    ks = ctx.v("_ks");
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
      const iVar = ctx.v("_i");
      const k = ctx.v("_k");
      if (node.props.length === 0) {
        out.push(
          `${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) { const ${k} = ${ks}[${iVar}]${ctx.tsTypes ? "!" : ""}; issues.push({ path: [...path, ${k}], code: "unrecognized_key" }); ${okVar} = false; }`,
        );
      } else {
        const known = JSON.stringify(node.props.map((p) => p.key));
        const set = ctx.v("_set");
        out.push(`${ind}const ${set} = new Set${ctx.tsTypes ? "<string>" : ""}(${known});`);
        out.push(
          `${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) { const ${k} = ${ks}[${iVar}]${ctx.tsTypes ? "!" : ""}; if (!${set}.has(${k})) { issues.push({ path: [...path, ${k}], code: "unrecognized_key" }); ${okVar} = false; } }`,
        );
      }
    }
  }
  out.push(`${ind}if (!${okVar}) return false;`);
  if (mode !== "domain") {
    emitObjectBounds(ctx, node, objVar, out, ind, true, ks);
  }
}

function emitResidualObjectColdSubFn(
  ctx: EmitContext,
  node: ObjectNode,
  skipKey: string,
  mode: ColdMode,
): string {
  const key = `${mode}:${ctx.residualObjectKey(node, skipKey)}`;
  const cached = ctx.coldResidualCache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName(coldResidualTag(mode));
  ctx.coldResidualCache.set(key, id);
  const inDepth = ctx.hasLazy;
  const bodyLines: string[] = [];
  emitObjectBodyCold(ctx, node, "v", bodyLines, "  ", mode, inDepth, skipKey);
  const used = findUsedIdentifiers(bodyLines, ["v", "path", "issues"]);
  const vName = used.has("v") ? "v" : "_v";
  const pName = used.has("path") ? "path" : "_path";
  const iName = used.has("issues") ? "issues" : "_issues";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const params = ctx.tsTypes
    ? `${vName}: _Obj, ${pName}: (string | number)[], ${iName}: ${ISSUE_TYPE}[]${depthParam}`
    : `${vName}, ${pName}, ${iName}${depthParam}`;
  const ret = ctx.tsTypes ? ": boolean" : "";
  ctx.helperFns.push(
    [`function ${id}(${params})${ret} {`, ...bodyLines, "  return true;", "}"].join("\n"),
  );
  return id;
}

// At this point all entries and the input size have passed. Converting
// distinct keys into the same key is the only remaining size failure.
function emitColdKeyCount(
  ctx: EmitContext,
  node: Extract<IRNode, { kind: "map" | "set" }>,
  expr: string,
  out: string[],
  ind: string,
  mode: "decode" | "encode",
  inLazy: boolean,
): void {
  const min = node.min;
  const key = node.kind === "set" ? node.item : node.key;
  if (min === undefined || min <= 1) return;
  if (isNodePureIdentity(key, ctx.analyzed.lazyDefs, mode)) return;
  const fn = emitConvertSubFn(ctx, key, mode);
  const converted = `${fn}(k${ctx.subDepthArg(key, inLazy)})`;
  const mf = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
  out.push(
    `${ind}if (new Set(Array.from(${expr}.keys(), k => ${converted})).size < ${min}) { issues.push({path:[...path], code:"too_small", expected:">= ${min} items"${mf}}); return false; }`,
  );
}

function emitColdLeaf(
  ctx: EmitContext,
  node: PrimitiveCheckNode,
  expr: string,
  out: string[],
  ind: string,
): void {
  const desc = ctx.useHelper("describeType");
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
      const okVar = ctx.v("_ok");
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
        const fmtConds = emitFormatCondition(ctx, node.format, expr, "fail").join(" || ");
        out.push(
          `${ind}if (${fmtConds}) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(node.format)}${mf} }); ${okVar} = false; }`,
        );
      }
      if (node.pattern !== undefined) {
        out.push(
          `${ind}if (!${ctx.reName(node.pattern)}.test(${expr})) { issues.push({ path: [...path], code: "invalid_string", expected: ${JSON.stringify(node.patternName ?? String(node.pattern))}${mf} }); ${okVar} = false; }`,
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
      const okVar = ctx.v("_ok");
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
          `${ind}if (!${ctx.useHelper("checkMultipleOf")}(${expr}, ${node.multipleOf})) { issues.push({ path: [...path], code: "not_multiple_of", expected: "multiple of ${node.multipleOf}"${mf} }); ${okVar} = false; }`,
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
      const msVar = ctx.v("_ms");
      out.push(`${ind}const ${msVar} = ${ctx.useHelper("readDateTime")}(${expr});`);
      out.push(
        `${ind}if (Number.isNaN(${msVar})) { issues.push({ path: [...path], code: "invalid_type", expected: "Date", received: ${desc}(${expr})${mf} }); return false; }`,
      );
      if (node.min !== undefined || node.max !== undefined) {
        const okVar = ctx.v("_ok");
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
      const guard = ctx.useHelper(node.file ? "isRealFile" : "isRealBlob");
      out.push(
        `${ind}if (!${guard}(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: ${JSON.stringify(ctor)}, received: ${desc}(${expr})${mf} }); return false; }`,
      );
      if (node.minSize !== undefined || node.maxSize !== undefined || node.mime !== undefined) {
        const okVar = ctx.v("_ok");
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
          const mm = ctx.useHelper("matchesMime");
          const mimeConst = ctx.mimeListConst(node.mime);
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
        `${ind}if (!${ctx.useHelper("isRealUint8Array")}(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "Uint8Array", received: ${desc}(${expr})${mf} }); return false; }`,
      );
      if (node.min !== undefined || node.max !== undefined) {
        const okVar = ctx.v("_ok");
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
    default: {
      const _: never = node;
      void _;
    }
  }
}

function emitColdContainer(
  ctx: EmitContext,
  node: ContainerNode,
  expr: string,
  out: string[],
  ind: string,
  mode: ColdMode,
  inLazy: boolean,
): void {
  const desc = ctx.useHelper("describeType");
  const mf = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
  switch (node.kind) {
    case "object": {
      out.push(
        `${ind}${objectHeaderGuard(expr, `{ issues.push({ path: [...path], code: "invalid_type", expected: "object", received: ${desc}(${expr})${mf} }); return false; }`)}`,
      );
      const hasConstraints =
        node.props.length > 0 ||
        node.extraKeys === "reject" ||
        node.minProps !== undefined ||
        node.maxProps !== undefined;
      if (!hasConstraints) return;
      const objVar = ctx.emitObjCast(expr, out, ind, "_o");
      emitObjectBodyCold(ctx, node, objVar, out, ind, mode, inLazy);
      return;
    }
    case "array": {
      out.push(
        `${ind}if (!Array.isArray(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "array", received: ${desc}(${expr})${mf} }); return false; }`,
      );
      const okVar = ctx.v("_ok");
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
      const itemFn = emitColdSubFn(ctx, node.item, mode);
      const iVar = ctx.v("_i");
      if (canFastSkipCold(ctx, node.item, mode)) {
        const itVar = ctx.v("_it");
        let skipExpr = emitFastLeafPassExpr(ctx, node.item, itVar);
        if (skipExpr === null) {
          const isFn = emitIsSubFn(ctx, node.item);
          skipExpr = `${isFn}(${itVar}${ctx.subDepthArg(node.item, inLazy)})`;
        }
        out.push(
          `${ind}for (let ${iVar} = 0; ${iVar} < ${expr}.length; ${iVar}++) { const ${itVar}${ctx.tsTypes ? ": unknown" : ""} = ${expr}[${iVar}]; if (${skipExpr}) continue; path.push(${iVar}); if (!${itemFn}(${itVar}, path, issues${ctx.subDepthArg(node.item, inLazy)})) ${okVar} = false; path.pop(); }`,
        );
      } else {
        out.push(
          `${ind}for (let ${iVar} = 0; ${iVar} < ${expr}.length; ${iVar}++) { path.push(${iVar}); if (!${itemFn}(${expr}[${iVar}], path, issues${ctx.subDepthArg(node.item, inLazy)})) ${okVar} = false; path.pop(); }`,
        );
      }
      if (node.unique) {
        if (mode === "domain" || isNodePureIdentity(node.item, ctx.analyzed.lazyDefs, mode)) {
          out.push(
            `${ind}if (${okVar} && !${ctx.useHelper("hasUniqueItems")}(${expr})) { issues.push({ path: [...path], code: "not_unique"${mf} }); ${okVar} = false; }`,
          );
        } else {
          const subTx = emitConvertSubFn(ctx, node.item, mode);
          const uArr = ctx.v("_ua");
          const ui = ctx.v("_ui");
          out.push(`${ind}if (${okVar}) {`);
          out.push(`${ind}  const ${uArr}${ctx.tsTypes ? ": unknown[]" : ""} = [];`);
          out.push(
            `${ind}  for (let ${ui} = 0; ${ui} < ${expr}.length; ${ui}++) ${uArr}.push(${subTx}(${expr}[${ui}]${ctx.subDepthArg(node.item, inLazy)}));`,
          );
          out.push(
            `${ind}  if (!${ctx.useHelper("hasUniqueItems")}(${uArr})) { issues.push({ path: [...path], code: "not_unique"${mf} }); ${okVar} = false; }`,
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
      const okVar = ctx.v("_ok");
      out.push(`${ind}let ${okVar} = true;`);
      for (let i = 0; i < node.items.length; i++) {
        const itemFn = emitColdSubFn(ctx, node.items[i]!, mode);
        out.push(
          `${ind}path.push(${i}); if (!${itemFn}(${expr}[${i}], path, issues${ctx.subDepthArg(node.items[i]!, inLazy)})) ${okVar} = false; path.pop();`,
        );
      }
      if (node.rest !== undefined) {
        const restFn = emitColdSubFn(ctx, node.rest, mode);
        const iVar = ctx.v("_i");
        out.push(
          `${ind}for (let ${iVar} = ${node.items.length}; ${iVar} < ${expr}.length; ${iVar}++) { path.push(${iVar}); if (!${restFn}(${expr}[${iVar}], path, issues${ctx.subDepthArg(node.rest, inLazy)})) ${okVar} = false; path.pop(); }`,
        );
      }
      out.push(`${ind}if (!${okVar}) return false;`);
      return;
    }
    case "record": {
      out.push(
        `${ind}${objectHeaderGuard(expr, `{ issues.push({ path: [...path], code: "invalid_type", expected: "object", received: ${desc}(${expr})${mf} }); return false; }`)}`,
      );
      if (node.plainObject) {
        const pVar = ctx.v("_rp");
        out.push(
          `${ind}const ${pVar}${ctx.tsTypes ? ": unknown" : ""} = Object.getPrototypeOf(${expr});`,
        );
        out.push(
          `${ind}if (${pVar} !== Object.prototype && ${pVar} !== null) { issues.push({ path: [...path], code: "invalid_type", expected: "object", received: ${desc}(${expr})${mf} }); return false; }`,
        );
      }
      const objVar = ctx.emitObjCast(expr, out, ind, "_rec");
      const okVar = ctx.v("_ok");
      const ks = ctx.v("_ks");
      const iVar = ctx.v("_i");
      const k = ctx.v("_k");
      const kFn = emitColdSubFn(ctx, node.key, mode);
      const vFn = emitColdSubFn(ctx, node.value, mode);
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
      const convertsKeys =
        mode !== "domain" && !isNodePureIdentity(node.key, ctx.analyzed.lazyDefs, mode);
      if (convertsKeys) {
        const keyConvFn = emitConvertSubFn(ctx, node.key, mode);
        const seen = ctx.v("_rseen");
        const kOk = ctx.v("_kok");
        const vOk = ctx.v("_vok");
        const rawVar = ctx.v("_rkv");
        const ksVar = ctx.v("_rks");
        out.push(`${ind}const ${seen} = new Set${ctx.tsTypes ? "<string>" : ""}();`);
        out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) {`);
        out.push(`${ind}  const ${k} = ${ks}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
        out.push(`${ind}  path.push(${k});`);
        out.push(
          `${ind}  const ${kOk} = ${kFn}(${k}, path, issues${ctx.subDepthArg(node.key, inLazy)});`,
        );
        out.push(
          `${ind}  const ${vOk} = ${vFn}(${objVar}[${k}], path, issues${ctx.subDepthArg(node.value, inLazy)});`,
        );
        out.push(`${ind}  if (${kOk} && ${vOk}) {`);
        out.push(
          `${ind}    const ${rawVar} = ${keyConvFn}(${k}${ctx.subDepthArg(node.key, inLazy)});`,
        );
        out.push(`${ind}    const ${ksVar} = ${ctx.useHelper("toRecordKey")}(${rawVar});`);
        out.push(
          `${ind}    if (${ksVar} === null) { issues.push({ path: [...path], code: "invalid_type", expected: "string", received: ${desc}(${rawVar}) }); ${okVar} = false; } else { ${seen}.add(${ksVar}); }`,
        );
        out.push(`${ind}  } else { ${okVar} = false; }`);
        out.push(`${ind}  path.pop();`);
        out.push(`${ind}}`);
        out.push(`${ind}if (!${okVar}) return false;`);
        out.push(
          `${ind}if (!${ctx.useHelper("checkRecordKeyCount")}(${ks}.length, ${seen}.size, path, issues, ${node.minProps}, ${JSON.stringify(node.message)})) return false;`,
        );
      } else {
        out.push(
          `${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) { const ${k} = ${ks}[${iVar}]${ctx.tsTypes ? "!" : ""}; path.push(${k}); if (!${kFn}(${k}, path, issues${ctx.subDepthArg(node.key, inLazy)})) ${okVar} = false; if (!${vFn}(${objVar}[${k}], path, issues${ctx.subDepthArg(node.value, inLazy)})) ${okVar} = false; path.pop(); }`,
        );
        out.push(`${ind}if (!${okVar}) return false;`);
      }
      return;
    }
    case "map": {
      out.push(
        `${ind}if (!${ctx.useHelper("isRealMap")}(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "Map", received: ${desc}(${expr})${mf} }); return false; }`,
      );
      const okVar = ctx.v("_ok");
      const idx = ctx.v("_mi");
      const kVar = ctx.v("_mk");
      const vVar = ctx.v("_mv");
      const kFn = emitColdSubFn(ctx, node.key, mode);
      const vFn = emitColdSubFn(ctx, node.value, mode);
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
        `${ind}for (const [${kVar}, ${vVar}] of ${expr}.entries()) { path.push(${idx}); if (!${kFn}(${kVar}, path, issues${ctx.subDepthArg(node.key, inLazy)})) ${okVar} = false; if (!${vFn}(${vVar}, path, issues${ctx.subDepthArg(node.value, inLazy)})) ${okVar} = false; path.pop(); ${idx}++; }`,
      );
      out.push(`${ind}if (!${okVar}) return false;`);
      if (mode !== "domain") emitColdKeyCount(ctx, node, expr, out, ind, mode, inLazy);
      return;
    }
    case "set": {
      out.push(
        `${ind}if (!${ctx.useHelper("isRealSet")}(${expr})) { issues.push({ path: [...path], code: "invalid_type", expected: "Set", received: ${desc}(${expr})${mf} }); return false; }`,
      );
      const okVar = ctx.v("_ok");
      const idx = ctx.v("_si");
      const itVar = ctx.v("_sv");
      const itFn = emitColdSubFn(ctx, node.item, mode);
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
        `${ind}for (const ${itVar} of ${expr}.values()) { path.push(${idx}); if (!${itFn}(${itVar}, path, issues${ctx.subDepthArg(node.item, inLazy)})) ${okVar} = false; path.pop(); ${idx}++; }`,
      );
      out.push(`${ind}if (!${okVar}) return false;`);
      if (mode !== "domain") emitColdKeyCount(ctx, node, expr, out, ind, mode, inLazy);
      return;
    }
    default: {
      const _: never = node;
      void _;
    }
  }
}

function emitColdCombinator(
  ctx: EmitContext,
  node: CombinatorNode,
  expr: string,
  out: string[],
  ind: string,
  mode: ColdMode,
  inLazy: boolean,
): void {
  const desc = ctx.useHelper("describeType");
  const mf = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
  switch (node.kind) {
    case "optional":
    case "readonly":
      emitColdNode(ctx, node.inner, expr, out, ind, mode, inLazy);
      return;
    case "catch":
      if (mode !== "decode") {
        emitColdNode(ctx, node.inner, expr, out, ind, mode, inLazy);
      } else if (node.isFactory) {
        const dec = emitConvertSubFn(ctx, node.inner, "decode");
        out.push(
          `${ind}if (${dec}(${expr}${ctx.subDepthArg(node.inner, inLazy)}) === _FAIL && !${ctx.useHelper("runFactory")}(${ctx.depExpr(node.fallbackValue)}, path, issues).ok) return false;`,
        );
      }
      return;
    case "nullable":
      out.push(`${ind}if (${expr} !== null) {`);
      emitColdNode(ctx, node.inner, expr, out, `${ind}  `, mode, inLazy);
      out.push(`${ind}}`);
      return;
    case "undefinable":
      out.push(`${ind}if (${expr} !== undefined) {`);
      emitColdNode(ctx, node.inner, expr, out, `${ind}  `, mode, inLazy);
      out.push(`${ind}}`);
      return;
    case "default":
      if (mode !== "decode") {
        emitColdNode(ctx, node.inner, expr, out, ind, mode, inLazy);
      } else {
        if (node.isFactory) {
          out.push(
            `${ind}if (${expr} === undefined && !${ctx.useHelper("runFactory")}(${ctx.depExpr(node.defaultValue)}, path, issues).ok) return false;`,
          );
        }
        out.push(`${ind}if (${expr} !== undefined) {`);
        emitColdNode(ctx, node.inner, expr, out, `${ind}  `, mode, inLazy);
        out.push(`${ind}}`);
      }
      return;
    case "instanceof": {
      const ctor = ctx.tsTypes
        ? `(${ctx.depExpr(node.ctor)} as unknown as abstract new (...a: never[]) => unknown)`
        : ctx.depExpr(node.ctor);
      out.push(
        `${ind}if (!(${expr} instanceof ${ctor})) { issues.push({ path: [...path], code: "invalid_type", expected: ${JSON.stringify(node.name)}, received: ${desc}(${expr})${mf} }); return false; }`,
      );
      return;
    }
    case "union": {
      const disc = unionDiscriminator(node);
      if (disc !== undefined) {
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
            fn: emitResidualObjectColdSubFn(ctx, objNode, disc.key, mode),
          });
        }
        if (canRes) {
          const dArg = ctx.hasLazy && inLazy ? ", _depth" : "";
          const keyJson = JSON.stringify(disc.key);
          const expectedVals = JSON.stringify(disc.cases.map((c) => String(c.value)).join(" | "));
          out.push(
            `${ind}${objectHeaderGuard(expr, `{ issues.push({ path: [...path], code: "invalid_union"${mf} }); return false; }`)}`,
          );
          const objVar = ctx.emitObjCast(expr, out, ind, "_uo");
          out.push(
            `${ind}if (!${ctx.hasOwn(objVar, keyJson)}) { issues.push({ path: [...path, ${keyJson}], code: "missing_key", expected: ${keyJson}${mf} }); return false; }`,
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
      const bestVar = ctx.v("_best");
      const bestD = ctx.v("_bd");
      out.push(`${ind}let ${bestVar}${ctx.tsTypes ? `: ${ISSUE_TYPE}[] | undefined` : ""};`);
      out.push(`${ind}let ${bestD} = -1;`);
      for (const opt of node.options) {
        const subFn = emitColdSubFn(ctx, opt, mode);
        const bi = ctx.v("_bi");
        const md = ctx.v("_md");
        const j = ctx.v("_j");
        out.push(
          `${ind}{ const ${bi}${ctx.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = []; if (${subFn}(${expr}, path, ${bi}${ctx.subDepthArg(opt, inLazy)})) return true; let ${md} = 0; for (let ${j} = 0; ${j} < ${bi}.length; ${j}++) { if (${bi}[${j}]${ctx.tsTypes ? "!" : ""}.path.length > ${md}) ${md} = ${bi}[${j}]${ctx.tsTypes ? "!" : ""}.path.length; } if (${bestVar} === undefined || ${md} > ${bestD} || (${md} === ${bestD} && ${bi}.length < ${bestVar}.length)) { ${bestVar} = ${bi}; ${bestD} = ${md}; } }`,
        );
      }
      out.push(
        `${ind}if (${bestVar} !== undefined && ${bestVar}.length > 0 && ${bestD} > path.length) { for(const issue of ${bestVar})issues.push(issue); } else { issues.push({ path: [...path], code: "invalid_union"${mf} }); }`,
      );
      out.push(`${ind}return false;`);
      return;
    }
    case "xor": {
      const mc = ctx.v("_xc");
      out.push(`${ind}let ${mc} = 0;`);
      for (let i = 0; i < node.options.length; i++) {
        const opt = node.options[i]!;
        const subFn = emitColdSubFn(ctx, opt, mode);
        const bi = ctx.v("_bi");
        const guard = i >= 2 ? `if (${mc} <= 1) ` : "";
        out.push(
          `${ind}${guard}{ const ${bi}${ctx.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = []; if (${subFn}(${expr}, path, ${bi}${ctx.subDepthArg(opt, inLazy)})) ${mc}++; }`,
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
      if (mode !== "decode") {
        const condIsFn = emitIsSubFn(ctx, node.condition);
        condCall = `${condIsFn}(${expr}${ctx.subDepthArg(node.condition, inLazy)})`;
      } else {
        const condFn = emitColdSubFn(ctx, node.condition, "decode");
        const ci = ctx.v("_ci");
        out.push(`${ind}const ${ci}${ctx.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = [];`);
        condCall = `${condFn}(${expr}, path, ${ci}${ctx.subDepthArg(node.condition, inLazy)})`;
      }
      if (node.thenBranch !== undefined && node.elseBranch !== undefined) {
        const tFn = emitColdSubFn(ctx, node.thenBranch, mode);
        const eFn = emitColdSubFn(ctx, node.elseBranch, mode);
        out.push(`${ind}if (${condCall}) {`);
        out.push(
          `${ind}  if (!${tFn}(${expr}, path, issues${ctx.subDepthArg(node.thenBranch, inLazy)})) return false;`,
        );
        out.push(`${ind}} else {`);
        out.push(
          `${ind}  if (!${eFn}(${expr}, path, issues${ctx.subDepthArg(node.elseBranch, inLazy)})) return false;`,
        );
        out.push(`${ind}}`);
      } else if (node.thenBranch !== undefined) {
        const tFn = emitColdSubFn(ctx, node.thenBranch, mode);
        out.push(`${ind}if (${condCall}) {`);
        out.push(
          `${ind}  if (!${tFn}(${expr}, path, issues${ctx.subDepthArg(node.thenBranch, inLazy)})) return false;`,
        );
        out.push(`${ind}}`);
      } else if (node.elseBranch !== undefined) {
        const eFn = emitColdSubFn(ctx, node.elseBranch, mode);
        out.push(`${ind}if (!${condCall}) {`);
        out.push(
          `${ind}  if (!${eFn}(${expr}, path, issues${ctx.subDepthArg(node.elseBranch, inLazy)})) return false;`,
        );
        out.push(`${ind}}`);
      }
      return;
    }
    case "intersection": {
      const lFn = emitColdSubFn(ctx, node.left, mode);
      const rFn = emitColdSubFn(ctx, node.right, mode);
      const okVar = ctx.v("_ok");
      out.push(`${ind}let ${okVar} = true;`);
      out.push(
        `${ind}if (!${lFn}(${expr}, path, issues${ctx.subDepthArg(node.left, inLazy)})) ${okVar} = false;`,
      );
      out.push(
        `${ind}if (!${rFn}(${expr}, path, issues${ctx.subDepthArg(node.right, inLazy)})) ${okVar} = false;`,
      );
      out.push(`${ind}if (!${okVar}) return false;`);
      if (
        mode !== "domain" &&
        (!isNodePureIdentity(node.left, ctx.analyzed.lazyDefs, mode) ||
          !isNodePureIdentity(node.right, ctx.analyzed.lazyDefs, mode))
      ) {
        const replay = (branch: IRNode) => {
          const fn = emitConvertSubFn(ctx, branch, mode);
          return `${fn}(${expr}${ctx.subDepthArg(branch, inLazy)})`;
        };
        out.push(
          `${ind}if (!${ctx.useHelper("mergeIntersect")}(${replay(node.left)}, ${replay(node.right)},path,issues).ok) return false;`,
        );
      }
      return;
    }
    case "refine": {
      const innerFn = emitColdSubFn(ctx, node.inner, mode);
      const innerArg = ctx.subDepthArg(node.inner, inLazy);
      const extraSegs =
        node.check.path !== undefined && node.check.path.length > 0
          ? `, ${node.check.path.map((seg) => JSON.stringify(seg)).join(", ")}`
          : "";
      const issuePathExpr = `[...path${extraSegs}]`;
      const msgLit =
        node.check.message === undefined ? "" : `, message: ${JSON.stringify(node.check.message)}`;
      out.push(`${ind}if (!${innerFn}(${expr}, path, issues${innerArg})) return false;`);
      let checked = expr;
      if (mode === "decode" && !isNodePureIdentity(node.inner, ctx.analyzed.lazyDefs)) {
        checked = ctx.v("_rv");
        out.push(
          `${ind}const ${checked} = ${emitConvertSubFn(ctx, node.inner, "decode")}(${expr}${innerArg});`,
        );
        out.push(`${ind}if (${checked} === _FAIL) return false;`);
      }
      out.push(
        `${ind}if (!${ctx.useHelper("testPredicate")}(${ctx.depExpr(node.check.fn)}, ${checked}${ctx.budgetArg(node, inLazy)})) { issues.push({ path: ${issuePathExpr}, code: "custom"${msgLit} }); return false; }`,
      );
      return;
    }
    case "codec": {
      if (mode === "domain") {
        emitColdNode(ctx, node.domain, expr, out, ind, "domain", inLazy);
        return;
      }
      if (mode === "decode") {
        const domFn = emitColdSubFn(ctx, node.domain, "decode");
        if (node.builtin === "jsonString") {
          out.push(
            `${ind}if (typeof ${expr} !== "string") { issues.push({ path: [...path], code: "custom", expected: "jsonString", received: ${desc}(${expr})${mf} }); return false; }`,
          );
          const decVar = ctx.v("_cd");
          out.push(`${ind}let ${decVar}${ctx.tsTypes ? ": unknown" : ""};`);
          out.push(
            `${ind}try { ${decVar} = JSON.parse(${expr}); } catch { issues.push({ path: [...path], code: "custom", expected: "jsonString", received: ${desc}(${expr})${mf} }); return false; }`,
          );
          out.push(
            `${ind}if (!${domFn}(${decVar}, path, issues${ctx.subDepthArg(node.domain, inLazy)})) return false;`,
          );
          return;
        }
        if (node.builtin !== undefined) {
          const wirePred = emitBuiltinCodecWireCheck(ctx, node.builtin, expr);
          let wireVal = expr;
          if (wirePred !== null) {
            out.push(
              `${ind}if (!${wirePred}) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(node.name)}, received: ${desc}(${expr})${mf} }); return false; }`,
            );
          } else {
            const wireFn = emitColdSubFn(ctx, node.wire, "decode");
            out.push(
              `${ind}if (!${wireFn}(${expr}, path, issues${ctx.subDepthArg(node.wire, inLazy)})) return false;`,
            );
            if (!isNodePureIdentity(node.wire, ctx.analyzed.lazyDefs, "decode")) {
              const wDecFn = emitConvertSubFn(ctx, node.wire, "decode");
              wireVal = ctx.v("_wv");
              out.push(
                `${ind}const ${wireVal} = ${wDecFn}(${expr}${ctx.subDepthArg(node.wire, inLazy)});`,
              );
              out.push(`${ind}if (${wireVal} === _FAIL) return false;`);
            }
          }
          const decVar = ctx.v("_cd");
          emitBuiltinDecode(ctx, node.builtin, wireVal, decVar, out, ind, true, wirePred === null);
          if (node.builtin === "isoDateTime") {
            const dExpr = ctx.tsTypes ? `(${decVar} as Date)` : decVar;
            out.push(
              `${ind}if (Number.isNaN(${dExpr}.getTime())) { issues.push({ path: [...path], code: "invalid_string", expected: "iso-datetime"${mf} }); return false; }`,
            );
          }
          out.push(
            `${ind}if (!${domFn}(${decVar}, path, issues${ctx.subDepthArg(node.domain, inLazy)})) return false;`,
          );
          return;
        }
        const wireFn = emitColdSubFn(ctx, node.wire, "decode");
        const decVar = ctx.v("_cd");
        out.push(
          `${ind}if (!${wireFn}(${expr}, path, issues${ctx.subDepthArg(node.wire, inLazy)})) return false;`,
        );
        let wireVal = expr;
        if (!isNodePureIdentity(node.wire, ctx.analyzed.lazyDefs, "decode")) {
          const wDecFn = emitConvertSubFn(ctx, node.wire, "decode");
          wireVal = ctx.v("_wv");
          out.push(
            `${ind}const ${wireVal} = ${wDecFn}(${expr}${ctx.subDepthArg(node.wire, inLazy)});`,
          );
          out.push(`${ind}if (${wireVal} === _FAIL) return false;`);
        }
        out.push(`${ind}let ${decVar}${ctx.tsTypes ? ": unknown" : ""};`);
        out.push(
          `${ind}try { ${decVar} = ${ctx.depExpr(node.decode)}.call(undefined, ${wireVal}); } catch (e) { issues.push({ path: [...path], code: "custom", message: e instanceof Error ? e.message : ${JSON.stringify(`codec ${node.name} decode failed`)} }); return false; }`,
        );
        out.push(
          `${ind}if (!${domFn}(${decVar}, path, issues${ctx.subDepthArg(node.domain, inLazy)})) return false;`,
        );
        return;
      }
      const domFn = emitColdSubFn(ctx, node.domain, "encode");
      const encVar = ctx.v("_ce");
      out.push(
        `${ind}if (!${domFn}(${expr}, path, issues${ctx.subDepthArg(node.domain, inLazy)})) return false;`,
      );
      let domVal = expr;
      if (!isNodePureIdentity(node.domain, ctx.analyzed.lazyDefs, "encode")) {
        const dEncFn = emitConvertSubFn(ctx, node.domain, "encode");
        domVal = ctx.v("_dv");
        out.push(
          `${ind}const ${domVal} = ${dEncFn}(${expr}${ctx.subDepthArg(node.domain, inLazy)});`,
        );
        out.push(`${ind}if (${domVal} === _FAIL) return false;`);
      }
      if (node.builtin !== undefined) {
        emitBuiltinEncode(ctx, node.builtin, domVal, encVar, out, ind, true);
        if (node.builtin === "jsonString") {
          out.push(
            `${ind}if (typeof ${encVar} !== "string") { issues.push({ path: [...path], code: "custom", expected: "jsonString", received: ${desc}(${encVar})${mf} }); return false; }`,
          );
          return;
        }
        const wirePred = emitBuiltinCodecWireCheck(ctx, node.builtin, encVar);
        if (wirePred !== null) {
          out.push(
            `${ind}if (!${wirePred}) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(node.name)}, received: ${desc}(${encVar})${mf} }); return false; }`,
          );
        } else {
          const wireFn = emitColdSubFn(ctx, node.wire, "encode");
          out.push(
            `${ind}if (!${wireFn}(${encVar}, path, issues${ctx.subDepthArg(node.wire, inLazy)})) return false;`,
          );
        }
        return;
      }
      const wireFn = emitColdSubFn(ctx, node.wire, "encode");
      out.push(`${ind}let ${encVar}${ctx.tsTypes ? ": unknown" : ""};`);
      out.push(
        `${ind}try { ${encVar} = ${ctx.depExpr(node.encode)}.call(undefined, ${domVal}); } catch (e) { issues.push({ path: [...path], code: "custom", message: e instanceof Error ? e.message : ${JSON.stringify(`codec ${node.name} encode failed`)} }); return false; }`,
      );
      out.push(
        `${ind}if (!${wireFn}(${encVar}, path, issues${ctx.subDepthArg(node.wire, inLazy)})) return false;`,
      );
      return;
    }
    case "transform": {
      if (mode === "domain") {
        emitColdNode(ctx, node.output, expr, out, ind, "domain", inLazy);
        return;
      }
      if (mode === "encode") {
        out.push(
          `${ind}issues.push({ path: [...path], code: "not_encodable", message: ${JSON.stringify(`One-way transform '${node.name}' cannot be encoded`)} }); return false;`,
        );
        return;
      }
      const innerFn = emitColdSubFn(ctx, node.inner, "decode");
      out.push(
        `${ind}if (!${innerFn}(${expr}, path, issues${ctx.subDepthArg(node.inner, inLazy)})) return false;`,
      );
      if (node.builtin !== undefined) {
        if (isGuaranteedStringOutput(node.inner)) return;
        let inVal = expr;
        if (!isNodePureIdentity(node.inner, ctx.analyzed.lazyDefs, "decode")) {
          const decInnerFn = emitConvertSubFn(ctx, node.inner, "decode");
          inVal = ctx.v("_tv");
          out.push(
            `${ind}const ${inVal} = ${decInnerFn}(${expr}${ctx.subDepthArg(node.inner, inLazy)});`,
          );
          out.push(`${ind}if (${inVal} === _FAIL) return false;`);
        }
        out.push(
          `${ind}if (typeof ${inVal} !== "string") { issues.push({ path: [...path], code: "invalid_type", expected: "string", received: ${ctx.useHelper("describeType")}(${inVal}) }); return false; }`,
        );
        return;
      }
      let inVal = expr;
      if (!isNodePureIdentity(node.inner, ctx.analyzed.lazyDefs, "decode")) {
        const decInnerFn = emitConvertSubFn(ctx, node.inner, "decode");
        inVal = ctx.v("_tv");
        out.push(
          `${ind}const ${inVal} = ${decInnerFn}(${expr}${ctx.subDepthArg(node.inner, inLazy)});`,
        );
        out.push(`${ind}if (${inVal} === _FAIL) return false;`);
      }
      const tr = ctx.v("_tr");
      out.push(`${ind}let ${tr}${ctx.tsTypes ? ": unknown" : ""};`);
      out.push(
        `${ind}try { ${tr}=${ctx.depExpr(node.fn)}.call(undefined, ${inVal}); } catch (e) { issues.push({ path: [...path], code: "custom", message: e instanceof Error ? e.message : ${JSON.stringify(`transform ${node.name} failed`)} }); return false; }`,
      );
      const output = emitColdSubFn(ctx, node.output, "decode");
      out.push(
        `${ind}if (!${output}(${tr},path,issues${ctx.subDepthArg(node.output, inLazy)})) return false;`,
      );
      return;
    }
    case "lazy": {
      const fn = emitLazyCold(ctx, node.id, mode);
      out.push(`${ind}if (!${fn}(${expr}, path, issues${ctx.depthArg(inLazy)})) return false;`);
      return;
    }
    case "custom":
      out.push(
        `${ind}if (!${ctx.useHelper("testPredicate")}(${ctx.depExpr(node.predicate)}, ${expr})) { issues.push({ path: [...path], code: "custom", expected: ${JSON.stringify(node.name)}, received: ${desc}(${expr})${mf} }); return false; }`,
      );
      return;
    default: {
      const _: never = node;
      void _;
    }
  }
}

function emitColdNode(
  ctx: EmitContext,
  node: IRNode,
  expr: string,
  out: string[],
  ind: string,
  mode: ColdMode,
  inLazy: boolean,
): void {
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
      emitColdLeaf(ctx, node, expr, out, ind);
      return;
    case "object":
    case "array":
    case "tuple":
    case "record":
    case "map":
    case "set":
      emitColdContainer(ctx, node, expr, out, ind, mode, inLazy);
      return;
    case "optional":
    case "readonly":
    case "nullable":
    case "undefinable":
    case "default":
    case "catch":
    case "instanceof":
    case "union":
    case "xor":
    case "conditional":
    case "intersection":
    case "refine":
    case "codec":
    case "transform":
    case "lazy":
    case "custom":
      emitColdCombinator(ctx, node, expr, out, ind, mode, inLazy);
      return;
    default: {
      const _: never = node;
      void _;
    }
  }
}
