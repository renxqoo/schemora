import type { IRNode, LiteralValue, ObjectNode } from "../../ir/ast.ts";
import { objectBranch } from "../../ir/discriminator.ts";
import {
  canAcceptUndefined,
  encodesUndefinedValue,
  hasPropertyDefault,
  isEncodableNode,
  isNodePureIdentity,
  isSafePlainKey,
} from "../../ir/properties.ts";
import { synthesizeUnionDispatch } from "../mid/decision-tree.ts";
import { isNodeStringEscapeFree } from "../mid/escape-free.ts";
import { emitBuiltinCodecStringifyExpr, emitDomainEncoding } from "./builtins.ts";
import type { EmitContext } from "./context.ts";
import { emitConvertSubFn } from "./emit-convert.ts";
import { emitIsSubFn } from "./emit-is.ts";
import { findUsedIdentifiers, objLiteralKey, propAccess, serializeLiteral } from "./utils.ts";

const DIGITS_RE = /^\d+$/;

type DiscStringifyMode = "str_safe" | "str_esc" | "num" | "bool";

interface DiscOverride {
  readonly key: string;
  readonly mode: DiscStringifyMode;
}

function emitLazyStringifyUndefined(
  ctx: EmitContext,
  id: string,
  allowEscapeFree: boolean,
): string {
  return ctx.ensureLazyHelper(id, allowEscapeFree ? "strU" : "strUEsc", (name, def) => {
    const bodyLines: string[] = [
      `  if (_depth > ${ctx.maxDepth}) throw new RangeError("Max stringify depth (${ctx.maxDepth}) exceeded");`,
    ];
    const outExpr = emitStringifyUndefinedExpr(ctx, def, bodyLines, "  ", true, allowEscapeFree);
    bodyLines.push(`  return ${outExpr};`);
    const ret = ctx.tsTypes ? ": string | undefined" : "";
    return [`function ${name}(_depth = 0)${ret} {`, ...bodyLines, "}"].join("\n");
  });
}

function emitStringifyUndefinedExpr(
  ctx: EmitContext,
  node: IRNode,
  out: string[],
  ind: string,
  inLazy: boolean,
  allowEscapeFree: boolean,
): string {
  if (!encodesUndefinedValue(node, ctx.analyzed.lazyDefs)) return "undefined";
  switch (node.kind) {
    case "optional":
    case "readonly":
    case "refine":
    case "nullable":
      return emitStringifyUndefinedExpr(ctx, node.inner, out, ind, inLazy, allowEscapeFree);
    case "default":
    case "catch": {
      const innerEscapeFree = allowEscapeFree && isNodeStringEscapeFree(node);
      return emitStringifyUndefinedExpr(ctx, node.inner, out, ind, inLazy, innerEscapeFree);
    }
    case "transform":
      return emitStringifyUndefinedExpr(ctx, node.output, out, ind, inLazy, allowEscapeFree);
    case "lazy": {
      const fn = emitLazyStringifyUndefined(ctx, node.id, allowEscapeFree);
      return `${fn}(${inLazy ? "_depth + 1" : "1"})`;
    }
    case "codec": {
      if (node.builtin !== undefined) {
        return emitBuiltinCodecStringifyExpr(ctx, node, "undefined", out, ind, inLazy, {
          emitStringifyExpr: (n, e, o, i, l) =>
            emitStringifyExpr(ctx, n, e, o, i, l, false, false, allowEscapeFree),
          emitEncSubFn: (n) => emitConvertSubFn(ctx, n, "encode"),
        });
      }
      if (node.stringifyWireDirect !== undefined) {
        return `${ctx.useHelper("requireJsonText")}(${ctx.depExpr(node.stringifyWireDirect)}.call(undefined, undefined))`;
      }
      const domVal = emitDomainEncoding(ctx, node.domain, "undefined", out, ind, inLazy, (n) =>
        emitConvertSubFn(ctx, n, "encode"),
      );
      const wVar = ctx.v("_uw");
      out.push(`${ind}const ${wVar} = ${ctx.depExpr(node.encode)}.call(undefined, ${domVal});`);
      const guard = emitIsSubFn(ctx, node.wire);
      const msg = JSON.stringify("Invalid wire value for codec " + node.name);
      out.push(
        `${ind}if (!${guard}(${wVar}${ctx.subDepthArg(node.wire, inLazy)})) throw new TypeError(${msg});`,
      );
      const res = ctx.v("_ur");
      out.push(`${ind}let ${res}${ctx.tsTypes ? ": string | undefined" : ""};`);
      out.push(`${ind}if (${wVar} === undefined) {`);
      const wireUndef = emitStringifyUndefinedExpr(
        ctx,
        node.wire,
        out,
        `${ind}  `,
        inLazy,
        allowEscapeFree,
      );
      out.push(`${ind}  ${res} = ${wireUndef};`);
      out.push(`${ind}} else {`);
      const wireDef = emitStringifyExpr(
        ctx,
        node.wire,
        wVar,
        out,
        `${ind}  `,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
      out.push(`${ind}  ${res} = ${wireDef};`);
      out.push(`${ind}}`);
      return res;
    }
    case "union":
    case "xor": {
      const res = ctx.v("_uu");
      out.push(`${ind}let ${res}${ctx.tsTypes ? ": string | undefined" : ""} = undefined;`);
      for (let i = 0; i < node.options.length; i++) {
        const opt = node.options[i]!;
        const isFn = emitIsSubFn(ctx, opt);
        const kw = i === 0 ? "if" : "} else if";
        out.push(`${ind}${kw} (${isFn}(undefined${ctx.subDepthArg(opt, inLazy)})) {`);
        const br = emitStringifyUndefinedExpr(ctx, opt, out, `${ind}  `, inLazy, allowEscapeFree);
        out.push(`${ind}  ${res} = ${br};`);
      }
      if (node.options.length > 0) out.push(`${ind}}`);
      return res;
    }
    case "conditional": {
      const condFn = emitIsSubFn(ctx, node.condition);
      const res = ctx.v("_uc");
      out.push(`${ind}let ${res}${ctx.tsTypes ? ": string | undefined" : ""} = undefined;`);
      out.push(`${ind}if (${condFn}(undefined${ctx.subDepthArg(node.condition, inLazy)})) {`);
      if (node.thenBranch !== undefined) {
        const br = emitStringifyUndefinedExpr(
          ctx,
          node.thenBranch,
          out,
          `${ind}  `,
          inLazy,
          allowEscapeFree,
        );
        out.push(`${ind}  ${res} = ${br};`);
      }
      if (node.elseBranch !== undefined) {
        out.push(`${ind}} else {`);
        const br = emitStringifyUndefinedExpr(
          ctx,
          node.elseBranch,
          out,
          `${ind}  `,
          inLazy,
          allowEscapeFree,
        );
        out.push(`${ind}  ${res} = ${br};`);
      }
      out.push(`${ind}}`);
      return res;
    }
    case "intersection": {
      const lVar = ctx.v("_ul");
      const rVar = ctx.v("_ur");
      const left = emitStringifyUndefinedExpr(ctx, node.left, out, ind, inLazy, allowEscapeFree);
      const right = emitStringifyUndefinedExpr(ctx, node.right, out, ind, inLazy, allowEscapeFree);
      out.push(`${ind}const ${lVar} = ${left};`);
      out.push(`${ind}const ${rVar} = ${right};`);
      return `(${lVar} === undefined ? ${rVar} : ${rVar} === undefined ? ${lVar} : ${ctx.useHelper("mergeJsonStrings")}(${lVar}, ${rVar}))`;
    }
    default:
      return "undefined";
  }
}

function emitLazyStringify(ctx: EmitContext, id: string, allowEscapeFree: boolean): string {
  return ctx.ensureLazyHelper(id, allowEscapeFree ? "str" : "strEsc", (name, def) =>
    emitStringifyFn(ctx, name, def, true, false, allowEscapeFree),
  );
}

export function emitStringifyFn(
  ctx: EmitContext,
  fnId: string,
  node: IRNode,
  isLazyDef = false,
  isSubFn = false,
  allowEscapeFree = true,
): string {
  const inDepth = isLazyDef || (isSubFn && ctx.hasLazy);
  const bodyLines: string[] = [];
  if (isLazyDef) {
    bodyLines.push(
      `  if (_depth > ${ctx.maxDepth}) throw new RangeError("Max stringify depth (${ctx.maxDepth}) exceeded");`,
    );
  }
  const outExpr = emitStringifyExpr(
    ctx,
    node,
    "v",
    bodyLines,
    "  ",
    inDepth,
    true,
    false,
    allowEscapeFree,
  );
  bodyLines.push(`  return ${outExpr};`);
  const paramName = findUsedIdentifiers(bodyLines, ["v"]).has("v") ? "v" : "_v";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const param = `${ctx.tsTypes ? `${paramName}: unknown` : paramName}${depthParam}`;
  const ret = ctx.tsTypes ? ": string" : "";
  return [`function ${fnId}(${param})${ret} {`, ...bodyLines, "}"].join("\n");
}

function emitStringifySubFn(ctx: EmitContext, node: IRNode, allowEscapeFree: boolean): string {
  if (node.kind === "lazy") return emitLazyStringify(ctx, node.id, allowEscapeFree);
  const key = `${allowEscapeFree ? "ef" : "esc"}:${ctx.nodeKey(node)}`;
  const cached = ctx.strSubCache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName("str");
  ctx.strSubCache.set(key, id);
  ctx.helperFns.push(emitStringifyFn(ctx, id, node, false, true, allowEscapeFree));
  return id;
}

function emitResidualObjectStrSubFn(
  ctx: EmitContext,
  node: ObjectNode,
  discKey: string,
  discMode: DiscStringifyMode,
  allowEscapeFree: boolean,
): string {
  const key = `${allowEscapeFree ? "ef" : "esc"}:${discMode}:${ctx.residualObjectKey(node, discKey)}`;
  const cached = ctx.strResidualCache.get(key);
  if (cached !== undefined) return cached;
  const id = ctx.fnName("strr");
  ctx.strResidualCache.set(key, id);
  const inDepth = ctx.hasLazy;
  const bodyLines: string[] = [];
  const strExpr = emitObjectStringify(
    ctx,
    node,
    "v",
    bodyLines,
    "  ",
    inDepth,
    true,
    allowEscapeFree,
    {
      key: discKey,
      mode: discMode,
    },
  );
  bodyLines.push(`  return ${strExpr};`);
  const paramName = findUsedIdentifiers(bodyLines, ["v"]).has("v") ? "v" : "_v";
  const depthParam = inDepth ? ", _depth = 0" : "";
  const param = `${ctx.tsTypes ? `${paramName}: _Obj` : paramName}${depthParam}`;
  const ret = ctx.tsTypes ? ": string" : "";
  ctx.helperFns.push([`function ${id}(${param})${ret} {`, ...bodyLines, "}"].join("\n"));
  return id;
}

function emitDiscOverrideExpr(ctx: EmitContext, mode: DiscStringifyMode, expr: string): string {
  switch (mode) {
    case "str_safe":
      return `'"' + ${ctx.tsTypes ? `(${expr} as string)` : expr} + '"'`;
    case "str_esc":
      return `${ctx.useHelper("escStr")}(${ctx.tsTypes ? `(${expr} as string)` : expr})`;
    case "num":
      return `("" + ${ctx.tsTypes ? `(${expr} as number)` : expr})`;
    case "bool":
      return `(${expr} ? "true" : "false")`;
  }
}

function emitMemberAppend(
  ctx: EmitContext,
  schema: IRNode,
  pv: string,
  appendExpr: (valExpr: string) => string,
  out: string[],
  ind: string,
  inLazy: boolean,
  allowEscapeFree: boolean,
  emitVal: (bInd: string) => string,
): void {
  const encodesUndef = encodesUndefinedValue(schema, ctx.analyzed.lazyDefs);
  if (!encodesUndef) {
    out.push(`${ind}if (${pv} !== undefined) {`);
    const valExpr = emitVal(`${ind}  `);
    out.push(`${ind}  ${appendExpr(valExpr)}`);
    out.push(`${ind}}`);
    return;
  }
  out.push(`${ind}if (${pv} !== undefined) {`);
  const valExpr = emitVal(`${ind}  `);
  out.push(`${ind}  ${appendExpr(valExpr)}`);
  out.push(`${ind}} else {`);
  const undefExpr = emitStringifyUndefinedExpr(
    ctx,
    schema,
    out,
    `${ind}  `,
    inLazy,
    allowEscapeFree,
  );
  if (undefExpr !== "undefined") {
    const uv = ctx.v("_uv");
    out.push(`${ind}  const ${uv} = ${undefExpr};`);
    out.push(`${ind}  if (${uv} !== undefined) {`);
    out.push(`${ind}    ${appendExpr(uv)}`);
    out.push(`${ind}  }`);
  }
  out.push(`${ind}}`);
}

function emitObjectStringify(
  ctx: EmitContext,
  node: ObjectNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  exprIsObj: boolean,
  allowEscapeFree: boolean,
  discOverride?: DiscOverride,
): string {
  const objVar = exprIsObj ? expr : ctx.emitObjCast(expr, out, ind, "_so");

  const isFixedReq = (p: ObjectNode["props"][number]) =>
    discOverride?.key === p.key ||
    ((!p.optional || hasPropertyDefault(p.schema)) && !canAcceptUndefined(p.schema, "domain"));
  let fixedPrefix = 0;
  if (node.extraKeys !== "passthrough") {
    while (fixedPrefix < node.props.length && isFixedReq(node.props[fixedPrefix]!)) {
      fixedPrefix++;
    }
  }

  const emitPropVal = (p: ObjectNode["props"][number], pv: string, bInd: string): string => {
    if (discOverride !== undefined && p.key === discOverride.key) {
      return emitDiscOverrideExpr(ctx, discOverride.mode, pv);
    }
    return emitStringifyExpr(ctx, p.schema, pv, out, bInd, inLazy, false, false, allowEscapeFree);
  };

  const emitCoalescedProps = (count: number, closeBrace: boolean): string => {
    const tokens: ({ lit: string } | { expr: string })[] = [];
    for (let i = 0; i < count; i++) {
      const p = node.props[i]!;
      const prefix = `${i === 0 ? "{" : ","}${JSON.stringify(p.key)}:`;
      const access = propAccess(objVar, p.key);
      if (discOverride !== undefined && p.key === discOverride.key) {
        if (discOverride.mode === "str_safe" && allowEscapeFree) {
          tokens.push({ lit: `${prefix}"` });
          tokens.push({ expr: ctx.tsTypes ? `(${access} as string)` : access });
          tokens.push({ lit: '"' });
        } else if (discOverride.mode === "str_esc" || discOverride.mode === "str_safe") {
          tokens.push({ lit: prefix });
          tokens.push({
            expr: `${ctx.useHelper("escStr")}(${ctx.tsTypes ? `(${access} as string)` : access})`,
          });
        } else if (discOverride.mode === "num") {
          tokens.push({ lit: prefix });
          tokens.push({ expr: ctx.tsTypes ? `(${access} as number)` : access });
        } else {
          tokens.push({ lit: prefix });
          tokens.push({ expr: `(${access} ? "true" : "false")` });
        }
      } else if (
        allowEscapeFree &&
        p.schema.kind === "string" &&
        isNodeStringEscapeFree(p.schema)
      ) {
        tokens.push({ lit: `${prefix}"` });
        tokens.push({ expr: ctx.tsTypes ? `(${access} as string)` : access });
        tokens.push({ lit: '"' });
      } else if (
        allowEscapeFree &&
        p.schema.kind === "enum" &&
        p.schema.values.every((v) => typeof v === "string") &&
        isNodeStringEscapeFree(p.schema)
      ) {
        tokens.push({ lit: `${prefix}"` });
        tokens.push({ expr: ctx.tsTypes ? `(${access} as string)` : access });
        tokens.push({ lit: '"' });
      } else if (p.schema.kind === "number" && p.schema.finite) {
        tokens.push({ lit: prefix });
        tokens.push({ expr: ctx.tsTypes ? `(${access} as number)` : access });
      } else if (p.schema.kind === "boolean") {
        tokens.push({ lit: prefix });
        tokens.push({ expr: `(${access} ? "true" : "false")` });
      } else {
        const pv = ctx.v("_sp");
        out.push(`${ind}const ${pv} = ${access};`);
        const valExpr = emitStringifyExpr(
          ctx,
          p.schema,
          pv,
          out,
          ind,
          inLazy,
          false,
          false,
          allowEscapeFree,
        );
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
    const sVar = ctx.v("_s");
    out.push(`${ind}let ${sVar} = ${emitCoalescedProps(fixedPrefix, false)};`);
    for (let pi = fixedPrefix; pi < node.props.length; pi++) {
      const p = node.props[pi]!;
      const pv = ctx.v("_sp");
      const keyJson = JSON.stringify(p.key);
      const keyPrefix = JSON.stringify(`,${JSON.stringify(p.key)}:`);
      if (isSafePlainKey(p.key) && !canAcceptUndefined(p.schema, "domain")) {
        out.push(`${ind}const ${pv} = ${propAccess(objVar, p.key)};`);
        out.push(
          `${ind}if (${pv} !== undefined && (Object.getPrototypeOf(${objVar}) === Object.prototype || ${ctx.hasOwn(objVar, keyJson)})) {`,
        );
        const valExpr = emitPropVal(p, pv, `${ind}  `);
        out.push(`${ind}  ${sVar} += ${keyPrefix} + ${valExpr};`);
        out.push(`${ind}}`);
      } else {
        out.push(`${ind}if (${ctx.hasOwn(objVar, keyJson)}) {`);
        out.push(`${ind}  const ${pv} = ${propAccess(objVar, p.key)};`);
        emitMemberAppend(
          ctx,
          p.schema,
          pv,
          (valExpr) => `${sVar} += ${keyPrefix} + ${valExpr};`,
          out,
          `${ind}  `,
          inLazy,
          allowEscapeFree,
          (bInd) => emitPropVal(p, pv, bInd),
        );
        out.push(`${ind}}`);
      }
    }
    return `${sVar} + "}"`;
  }

  const sVar = ctx.v("_s");
  const sepVar = ctx.v("_sep");
  out.push(`${ind}let ${sVar} = "{";`);
  out.push(`${ind}let ${sepVar} = "";`);
  for (let pi = 0; pi < node.props.length; pi++) {
    const p = node.props[pi]!;
    const isLast = pi === node.props.length - 1 && node.extraKeys !== "passthrough";
    const pv = ctx.v("_sp");
    const keyJson = JSON.stringify(p.key);
    const keyPrefix = JSON.stringify(`${JSON.stringify(p.key)}:`);
    const hasExpr = ctx.hasOwn(objVar, keyJson);
    out.push(`${ind}if (${hasExpr}) {`);
    out.push(`${ind}  const ${pv} = ${propAccess(objVar, p.key)};`);
    emitMemberAppend(
      ctx,
      p.schema,
      pv,
      (valExpr) =>
        isLast
          ? `${sVar} += ${sepVar} + ${keyPrefix} + ${valExpr};`
          : `${sVar} += ${sepVar} + ${keyPrefix} + ${valExpr}; ${sepVar} = ",";`,
      out,
      `${ind}  `,
      inLazy,
      allowEscapeFree,
      (bInd) => emitPropVal(p, pv, bInd),
    );
    out.push(`${ind}}`);
  }
  if (node.extraKeys === "passthrough") {
    const known = JSON.stringify(node.props.map((p) => p.key));
    const set = ctx.v("_kset");
    const ks = ctx.v("_ks");
    const iVar = ctx.v("_i");
    const k = ctx.v("_k");
    const kv = ctx.v("_kv");
    out.push(`${ind}const ${set} = new Set${ctx.tsTypes ? "<string>" : ""}(${known});`);
    out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
    out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) {`);
    out.push(`${ind}  const ${k} = ${ks}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
    out.push(`${ind}  if (${set}.has(${k})) continue;`);
    out.push(`${ind}  const ${kv} = ${objVar}[${k}];`);
    out.push(`${ind}  if (${kv} === undefined) continue;`);
    out.push(
      `${ind}  ${sVar} += ${sepVar} + ${ctx.useHelper("escStr")}(${k}) + ":" + (JSON.stringify(${kv}) ?? "null");`,
    );
    out.push(`${ind}  ${sepVar} = ",";`);
    out.push(`${ind}}`);
  }
  return `${sVar} + "}"`;
}

function emitStringifyExpr(
  ctx: EmitContext,
  node: IRNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  isTopOfFn = false,
  exprIsObj = false,
  allowEscapeFree = true,
): string {
  if (ctx.shouldOutline(node, isTopOfFn)) {
    const fn = emitStringifySubFn(ctx, node, allowEscapeFree);
    return `${fn}(${expr}${ctx.subDepthArg(node, inLazy)})`;
  }
  switch (node.kind) {
    case "string": {
      const strExpr = ctx.tsTypes ? `(${expr} as string)` : expr;
      if (allowEscapeFree && isNodeStringEscapeFree(node)) {
        return `'"' + ${strExpr} + '"'`;
      }
      return `${ctx.useHelper("escStr")}(${strExpr})`;
    }
    case "number": {
      // ECMA-262 guarantees `"" + (-0) === "0"` — zero ternary branching needed for finite numbers!
      const numExpr = ctx.tsTypes ? `(${expr} as number)` : expr;
      if (node.finite) {
        return `("" + ${numExpr})`;
      }
      const nVar = ctx.v("_n");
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
      return `'"' + (${ctx.tsTypes ? `(${expr} as Date)` : expr}).toISOString() + '"'`;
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
      return emitStringifyExpr(
        ctx,
        node.output,
        expr,
        out,
        ind,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
    case "intersection": {
      if (isEncodableNode(node, ctx.analyzed.lazyDefs)) {
        const encFn = emitConvertSubFn(ctx, node, "encode");
        const ev = ctx.v("_si");
        out.push(`${ind}const ${ev} = ${encFn}(${expr}${ctx.subDepthArg(node, inLazy)});`);
        out.push(
          `${ind}if (${ev} === _FAIL) throw new TypeError("Invalid intersection encoding");`,
        );
        return `(JSON.stringify(${ev}) ?? "null")`;
      }
      const leftFn = emitStringifySubFn(ctx, node.left, allowEscapeFree);
      const rightFn = emitStringifySubFn(ctx, node.right, allowEscapeFree);
      return `${ctx.useHelper("mergeJsonStrings")}(${leftFn}(${expr}${ctx.subDepthArg(node.left, inLazy)}), ${rightFn}(${expr}${ctx.subDepthArg(node.right, inLazy)}))`;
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
      const safe = allowEscapeFree && isNodeStringEscapeFree(node);
      if (allStrings) {
        const sExpr = ctx.tsTypes ? `(${expr} as string)` : expr;
        return safe ? `'"' + ${sExpr} + '"'` : `${ctx.useHelper("escStr")}(${sExpr})`;
      }
      if (allNumbers) return `("" + ${ctx.tsTypes ? `(${expr} as number)` : expr})`;
      return `(typeof ${expr} === "string" ? ${safe ? `'"' + ${expr} + '"'` : `${ctx.useHelper("escStr")}(${expr})`} : "" + ${ctx.tsTypes ? `(${expr} as number)` : expr})`;
    }
    case "default":
    case "catch": {
      // Fallbacks bypass inner validation, so escape-free assumptions cannot cross
      // into an unvalidated default/catch subtree (including nullable/object/array children).
      const innerEscapeFree = allowEscapeFree && isNodeStringEscapeFree(node);
      return emitStringifyExpr(
        ctx,
        node.inner,
        expr,
        out,
        ind,
        inLazy,
        false,
        false,
        innerEscapeFree,
      );
    }
    case "optional":
    case "readonly":
    case "refine":
      return emitStringifyExpr(
        ctx,
        node.inner,
        expr,
        out,
        ind,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
    case "nullable": {
      const res = ctx.v("_sn");
      out.push(`${ind}let ${res} = "null";`);
      out.push(`${ind}if (${expr} !== null) {`);
      const inner = emitStringifyExpr(
        ctx,
        node.inner,
        expr,
        out,
        `${ind}  `,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
      out.push(`${ind}  ${res} = ${inner};`);
      out.push(`${ind}}`);
      return res;
    }
    case "undefinable": {
      const res = ctx.v("_su");
      out.push(`${ind}let ${res} = "null";`);
      out.push(`${ind}if (${expr} !== undefined) {`);
      const inner = emitStringifyExpr(
        ctx,
        node.inner,
        expr,
        out,
        `${ind}  `,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
      out.push(`${ind}  ${res} = ${inner};`);
      out.push(`${ind}}`);
      return res;
    }
    case "object":
      return emitObjectStringify(ctx, node, expr, out, ind, inLazy, exprIsObj, allowEscapeFree);
    case "array": {
      const arrVar = ctx.tsTypes ? ctx.v("_sa") : expr;
      if (ctx.tsTypes) out.push(`${ind}const ${arrVar} = ${expr} as readonly unknown[];`);
      const lenVar = ctx.v("_len");
      const sVar = ctx.v("_s");
      const iVar = ctx.v("_i");
      out.push(`${ind}const ${lenVar} = ${arrVar}.length;`);
      // JSC serializes arrays of uniform primitive rows very efficiently.
      // Always project fresh rows so undeclared fields and input toJSON
      // hooks cannot affect the response. Keep other shapes on the general path.
      const row = node.item;
      if (
        ctx.targetEngine === "bun" &&
        row.kind === "object" &&
        row.extraKeys !== "passthrough" &&
        row.props.length > 0 &&
        row.props.every(
          (p) =>
            !p.optional &&
            p.key !== "__proto__" &&
            !DIGITS_RE.test(p.key) &&
            ["string", "number", "boolean", "enum", "null"].includes(p.schema.kind),
        )
      ) {
        const temp = ctx.v("_row");
        const props = row.props.map((p) => `${objLiteralKey(p.key)}:${propAccess(temp, p.key)}`);
        out.push(`${ind}const ${sVar}=new Array${ctx.tsTypes ? "<unknown>" : ""}(${lenVar});`);
        out.push(`${ind}for(let ${iVar}=0;${iVar}<${lenVar};${iVar}++){`);
        out.push(`${ind}  const ${temp}=${arrVar}[${iVar}]${ctx.tsTypes ? " as _Obj" : ""};`);
        out.push(`${ind}  ${sVar}[${iVar}]={${props.join(",")}};`);
        out.push(`${ind}}`);
        return `JSON.stringify(${sVar})`;
      }
      // One item body per level. Duplicating it for the first item
      // made source size exponential for nested arrays.
      const itVal = ctx.v("_it");
      out.push(`${ind}let ${sVar} = "[";`);
      out.push(`${ind}for (let ${iVar}=0; ${iVar}<${lenVar}; ${iVar}++) {`);
      out.push(`${ind}  const ${itVal}=${arrVar}[${iVar}];`);
      const itStr = emitStringifyExpr(
        ctx,
        node.item,
        itVal,
        out,
        `${ind}  `,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
      out.push(`${ind}  ${sVar} += (${iVar} ? "," : "") + ${itStr};`);
      out.push(`${ind}}`);
      out.push(`${ind}${sVar} += "]";`);
      return sVar;
    }
    case "tuple": {
      const arrVar = ctx.tsTypes ? ctx.v("_st") : expr;
      if (ctx.tsTypes) out.push(`${ind}const ${arrVar} = ${expr} as readonly unknown[];`);
      if (node.items.length === 0 && node.rest === undefined) return '"[]"';
      const sVar = ctx.v("_s");
      out.push(`${ind}let ${sVar} = "[";`);
      for (let i = 0; i < node.items.length; i++) {
        const tv = ctx.v("_ti");
        out.push(`${ind}const ${tv} = ${arrVar}[${i}];`);
        const ts = emitStringifyExpr(
          ctx,
          node.items[i]!,
          tv,
          out,
          ind,
          inLazy,
          false,
          false,
          allowEscapeFree,
        );
        out.push(`${ind}${sVar} += ${i > 0 ? '"," + ' : ""}${ts};`);
      }
      if (node.rest !== undefined) {
        const iVar = ctx.v("_i");
        out.push(
          `${ind}for (let ${iVar} = ${node.items.length}; ${iVar} < ${arrVar}.length; ${iVar}++) {`,
        );
        const rv = ctx.v("_tr");
        out.push(`${ind}  const ${rv} = ${arrVar}[${iVar}];`);
        const rs = emitStringifyExpr(
          ctx,
          node.rest,
          rv,
          out,
          `${ind}  `,
          inLazy,
          false,
          false,
          allowEscapeFree,
        );
        out.push(`${ind}  ${sVar} += (${iVar} > 0 ? "," : "") + ${rs};`);
        out.push(`${ind}}`);
      }
      return `${sVar} + "]"`;
    }
    case "record": {
      const objVar = ctx.emitObjCast(expr, out, ind, "_sr");
      const sVar = ctx.v("_s");
      const sepVar = ctx.v("_sep");
      const ks = ctx.v("_ks");
      const iVar = ctx.v("_i");
      const k = ctx.v("_k");
      const kv = ctx.v("_kv");
      const seen =
        !isNodePureIdentity(node.key, ctx.analyzed.lazyDefs, "encode") &&
        isEncodableNode(node.key, ctx.analyzed.lazyDefs)
          ? ctx.v("_seen")
          : undefined;
      if (seen) {
        out.push(`${ind}const ${seen} = new Set${ctx.tsTypes ? "<string>" : ""}();`);
      }
      out.push(`${ind}let ${sVar} = "{";`);
      out.push(`${ind}let ${sepVar} = "";`);
      out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
      out.push(`${ind}for (let ${iVar} = 0; ${iVar} < ${ks}.length; ${iVar}++) {`);
      out.push(`${ind}  const ${k} = ${ks}[${iVar}]${ctx.tsTypes ? "!" : ""};`);
      let key = k;
      if (seen) {
        key = ctx.v("_encodedKey");
        const fn = emitConvertSubFn(ctx, node.key, "encode");
        out.push(
          `${ind}  const ${key} = ${ctx.useHelper("claimRecordKey")}(${seen}, ${fn}(${k}${ctx.subDepthArg(node.key, inLazy)}));`,
        );
      }
      out.push(`${ind}  const ${kv} = ${objVar}[${k}];`);
      const kExpr =
        allowEscapeFree && isNodeStringEscapeFree(node.key)
          ? `'"' + ${key} + '"'`
          : `${ctx.useHelper("escStr")}(${key})`;
      emitMemberAppend(
        ctx,
        node.value,
        kv,
        (vs) => `${sVar} += ${sepVar} + ${kExpr} + ":" + ${vs}; ${sepVar} = ",";`,
        out,
        `${ind}  `,
        inLazy,
        allowEscapeFree,
        (bInd) =>
          emitStringifyExpr(ctx, node.value, kv, out, bInd, inLazy, false, false, allowEscapeFree),
      );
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
          const discMode: DiscStringifyMode =
            typeof c.value === "string"
              ? allowEscapeFree && isNodeStringEscapeFree(discProp.schema)
                ? "str_safe"
                : "str_esc"
              : typeof c.value === "number"
                ? "num"
                : "bool";
          resolved.push({
            value: c.value,
            fn: emitResidualObjectStrSubFn(ctx, objNode, disc.key, discMode, allowEscapeFree),
          });
        }
        if (canRes) {
          const dArg = ctx.hasLazy && inLazy ? ", _depth" : "";
          const objVar = ctx.emitObjCast(expr, out, ind, "_suo");
          const sVar = ctx.v("_su");
          out.push(`${ind}let ${sVar}${ctx.tsTypes ? ": string" : ""};`);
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
      const sVar = ctx.v("_su");
      out.push(`${ind}let ${sVar}${ctx.tsTypes ? ": string" : ""};`);
      for (let i = 0; i < node.options.length; i++) {
        const opt = node.options[i]!;
        const isFn = emitIsSubFn(ctx, opt);
        const strFn = emitStringifySubFn(ctx, opt, allowEscapeFree);
        const dArg = ctx.subDepthArg(opt, inLazy);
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
      const condFn = emitIsSubFn(ctx, node.condition);
      const condCall = `${condFn}(${expr}${ctx.subDepthArg(node.condition, inLazy)})`;
      const sVar = ctx.v("_sc");
      out.push(`${ind}let ${sVar}${ctx.tsTypes ? ": string" : ""};`);
      out.push(`${ind}if (${condCall}) {`);
      if (node.thenBranch !== undefined) {
        const ts = emitStringifyExpr(
          ctx,
          node.thenBranch,
          expr,
          out,
          `${ind}  `,
          inLazy,
          false,
          false,
          allowEscapeFree,
        );
        out.push(`${ind}  ${sVar} = ${ts};`);
      } else {
        out.push(`${ind}  ${sVar} = JSON.stringify(${expr}) ?? "null";`);
      }
      out.push(`${ind}} else {`);
      if (node.elseBranch !== undefined) {
        const es = emitStringifyExpr(
          ctx,
          node.elseBranch,
          expr,
          out,
          `${ind}  `,
          inLazy,
          false,
          false,
          allowEscapeFree,
        );
        out.push(`${ind}  ${sVar} = ${es};`);
      } else {
        out.push(`${ind}  ${sVar} = JSON.stringify(${expr}) ?? "null";`);
      }
      out.push(`${ind}}`);
      return sVar;
    }
    case "codec": {
      if (node.builtin !== undefined) {
        return emitBuiltinCodecStringifyExpr(ctx, node, expr, out, ind, inLazy, {
          emitStringifyExpr: (n, e, o, i, l) =>
            emitStringifyExpr(ctx, n, e, o, i, l, false, false, allowEscapeFree),
          emitEncSubFn: (n) => emitConvertSubFn(ctx, n, "encode"),
        });
      }
      if (node.stringifyWireDirect !== undefined) {
        return `${ctx.useHelper("requireJsonText")}(${ctx.depExpr(node.stringifyWireDirect)}.call(undefined, ${expr}))`;
      }
      const domVal = emitDomainEncoding(ctx, node.domain, expr, out, ind, inLazy, (n) =>
        emitConvertSubFn(ctx, n, "encode"),
      );
      const wVar = ctx.v("_cw");
      out.push(`${ind}const ${wVar} = ${ctx.depExpr(node.encode)}.call(undefined, ${domVal});`);
      const guard = emitIsSubFn(ctx, node.wire);
      const msg = JSON.stringify("Invalid wire value for codec " + node.name);
      out.push(
        `${ind}if (!${guard}(${wVar}${ctx.subDepthArg(node.wire, inLazy)})) throw new TypeError(${msg});`,
      );
      return emitStringifyExpr(
        ctx,
        node.wire,
        wVar,
        out,
        ind,
        inLazy,
        false,
        false,
        allowEscapeFree,
      );
    }
    case "lazy": {
      const fn = emitLazyStringify(ctx, node.id, allowEscapeFree);
      return `${fn}(${expr}${ctx.depthArg(inLazy)})`;
    }
    default: {
      const _: never = node;
      void _;
      return '""';
    }
  }
}
