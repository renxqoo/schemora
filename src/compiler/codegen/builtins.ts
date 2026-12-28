import type { BuiltinCodecId, BuiltinTransformId, CodecNode, IRNode } from "../../ir/ast.ts";
import { needsRuntimeDep } from "../../ir/deps.ts";
import { isNodePureIdentity } from "../../ir/properties.ts";
import type { EmitContext, HelperName } from "./context.ts";
import { serializePrimitiveDefault } from "./utils.ts";

export interface BuiltinCodecStringifyCallbacks {
  readonly emitStringifyExpr: (
    node: IRNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
  ) => string;
  readonly emitEncSubFn: (node: IRNode) => string;
}

interface BuiltinCodecSpec {
  readonly wireCheckHelper?: HelperName;
  readonly decodeExpr: (ctx: EmitContext, wireExpr: string, wireIsUnknown: boolean) => string;
  readonly decodeMayThrow?: true;
  readonly encodeExpr: (ctx: EmitContext, domExpr: string, domIsUnknown: boolean) => string;
  readonly encodeMayThrow?: true;
  readonly stringifyExpr: (
    ctx: EmitContext,
    node: CodecNode,
    expr: string,
    out: string[],
    ind: string,
    inLazy: boolean,
    cbs: BuiltinCodecStringifyCallbacks,
  ) => string;
}

function asStr(ctx: EmitContext, expr: string, isUnknown: boolean): string {
  return isUnknown && ctx.tsTypes ? `${expr} as string` : expr;
}

function asDate(ctx: EmitContext, expr: string, isUnknown: boolean): string {
  return isUnknown && ctx.tsTypes ? `(${expr} as Date)` : expr;
}

function asBigInt(ctx: EmitContext, expr: string, isUnknown: boolean): string {
  return isUnknown && ctx.tsTypes ? `(${expr} as bigint)` : expr;
}

function asNum(ctx: EmitContext, expr: string, isUnknown: boolean): string {
  return isUnknown && ctx.tsTypes ? `${expr} as number` : expr;
}

const BUILTIN_CODEC_SPECS: Readonly<Record<BuiltinCodecId, BuiltinCodecSpec>> = {
  isoDateTime: {
    decodeExpr: (ctx, wire, unk) => `new Date(${asStr(ctx, wire, unk)})`,
    encodeExpr: (ctx, dom, unk) => `${asDate(ctx, dom, unk)}.toISOString()`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as Date` : expr}).toISOString() + '"'`,
  },
  isoDate: {
    decodeExpr: (ctx, wire, unk) => `new Date((${asStr(ctx, wire, unk)}) + "T00:00:00.000Z")`,
    encodeExpr: (ctx, dom, unk) => `${asDate(ctx, dom, unk)}.toISOString().slice(0, 10)`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as Date` : expr}).toISOString().slice(0, 10) + '"'`,
  },
  numberString: {
    decodeExpr: (_ctx, wire) => `Number(${wire})`,
    encodeExpr: (ctx, dom, unk) => `"" + (${asNum(ctx, dom, unk)})`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as number` : expr}) + '"'`,
  },
  intString: {
    decodeExpr: (_ctx, wire) => `Number(${wire})`,
    encodeExpr: (ctx, dom, unk) => `"" + (${asNum(ctx, dom, unk)})`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as number` : expr}) + '"'`,
  },
  bigintString: {
    decodeExpr: (ctx, wire, unk) => `BigInt(${asStr(ctx, wire, unk)})`,
    decodeMayThrow: true,
    encodeExpr: (ctx, dom, unk) => `${asBigInt(ctx, dom, unk)}.toString()`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as bigint` : expr}).toString() + '"'`,
  },
  stringBool: {
    wireCheckHelper: "isStringBoolWire",
    decodeExpr: (ctx, wire) => `${ctx.useHelper("decodeStringBool")}(${wire})`,
    encodeExpr: (_ctx, dom) => `(${dom} ? "true" : "false")`,
    stringifyExpr: (_ctx, _node, expr) => `(${expr} ? '"true"' : '"false"')`,
  },
  jsonString: {
    decodeExpr: (ctx, wire, unk) => `JSON.parse(${asStr(ctx, wire, unk)})`,
    encodeExpr: (_ctx, dom) => `JSON.stringify(${dom})`,
    encodeMayThrow: true,
    stringifyExpr: (ctx, node, expr, out, ind, inLazy, cbs) => {
      const domVal = emitDomainEncoding(ctx, node.domain, expr, out, ind, inLazy, cbs.emitEncSubFn);
      return `${ctx.useHelper("stringifyJsonWire")}(${domVal})`;
    },
  },
  coerceInt: {
    wireCheckHelper: "isCoerceIntWire",
    decodeExpr: (ctx, wire) => `${ctx.useHelper("decodeCoerceNumber")}(${wire})`,
    encodeExpr: (_ctx, dom) => dom,
    stringifyExpr: (ctx, _node, expr) => `("" + ${ctx.tsTypes ? `(${expr} as number)` : expr})`,
  },
  coerceNumber: {
    wireCheckHelper: "isCoerceNumberWire",
    decodeExpr: (ctx, wire) => `${ctx.useHelper("decodeCoerceNumber")}(${wire})`,
    encodeExpr: (_ctx, dom) => dom,
    stringifyExpr: (ctx, _node, expr) => `("" + ${ctx.tsTypes ? `(${expr} as number)` : expr})`,
  },
  coerceBigInt: {
    wireCheckHelper: "isCoerceBigIntWire",
    decodeExpr: (ctx, wire) => `${ctx.useHelper("decodeCoerceBigInt")}(${wire})`,
    decodeMayThrow: true,
    encodeExpr: (ctx, dom, unk) => `${asBigInt(ctx, dom, unk)}.toString()`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as bigint` : expr}).toString() + '"'`,
  },
  coerceBoolean: {
    wireCheckHelper: "isCoerceBoolWire",
    decodeExpr: (ctx, wire) => `${ctx.useHelper("decodeCoerceBool")}(${wire})`,
    encodeExpr: (_ctx, dom) => dom,
    stringifyExpr: (_ctx, _node, expr) => `(${expr} ? "true" : "false")`,
  },
  coerceDate: {
    wireCheckHelper: "isCoerceDateWire",
    decodeExpr: (ctx, wire) => `${ctx.useHelper("decodeCoerceDate")}(${wire})`,
    encodeExpr: (ctx, dom, unk) => `${asDate(ctx, dom, unk)}.toISOString()`,
    stringifyExpr: (ctx, _node, expr) =>
      `'"' + (${ctx.tsTypes ? `${expr} as Date` : expr}).toISOString() + '"'`,
  },
  coerceString: {
    wireCheckHelper: "isCoerceStringWire",
    decodeExpr: (_ctx, wire) => `String(${wire})`,
    encodeExpr: (_ctx, dom) => dom,
    stringifyExpr: (_ctx, node, expr, out, ind, inLazy, cbs) =>
      cbs.emitStringifyExpr(node.domain, expr, out, ind, inLazy),
  },
};

const BUILTIN_TRANSFORM_METHODS: Readonly<Record<BuiltinTransformId, string>> = {
  trim: "trim",
  toLowerCase: "toLowerCase",
  toUpperCase: "toUpperCase",
};

export function emitFallback(
  ctx: EmitContext,
  value: unknown,
  isFactory: boolean,
  result: string,
  out: string[],
  ind: string,
): void {
  if (!isFactory) {
    const expr = needsRuntimeDep(value, false)
      ? ctx.depExpr(value)
      : serializePrimitiveDefault(value);
    out.push(`${ind}${result} = ${expr};`);
    return;
  }
  const fallback = ctx.v("_fb");
  out.push(`${ind}const ${fallback} = ${ctx.useHelper("runFactory")}(${ctx.depExpr(value)});`);
  out.push(`${ind}if (!${fallback}.ok) return _FAIL;`);
  out.push(`${ind}${result} = ${fallback}.value;`);
}

export function emitBuiltinCodecWireCheck(
  ctx: EmitContext,
  builtin: BuiltinCodecId,
  expr: string,
): string | null {
  const helper = BUILTIN_CODEC_SPECS[builtin].wireCheckHelper;
  return helper !== undefined ? `${ctx.useHelper(helper)}(${expr})` : null;
}

export function emitBuiltinDecode(
  ctx: EmitContext,
  builtin: BuiltinCodecId,
  wire: string,
  result: string,
  out: string[],
  ind: string,
  cold: boolean,
  wireIsUnknown = false,
): void {
  const spec = BUILTIN_CODEC_SPECS[builtin];
  const expr = spec.decodeExpr(ctx, wire, wireIsUnknown);
  const type = ctx.tsTypes ? ": unknown" : "";
  if (!spec.decodeMayThrow) {
    out.push(`${ind}const ${result}${type} = ${expr};`);
    return;
  }
  const failure = cold
    ? `issues.push({ path:[...path], code:"custom", message:e instanceof Error ? e.message : "codec ${builtin} decode failed" }); return false;`
    : "return _FAIL;";
  out.push(`${ind}let ${result}${type};`);
  out.push(`${ind}try { ${result} = ${expr}; } catch${cold ? " (e)" : ""} { ${failure} }`);
}

export function emitBuiltinEncode(
  ctx: EmitContext,
  builtin: BuiltinCodecId,
  domain: string,
  result: string,
  out: string[],
  ind: string,
  cold: boolean,
): void {
  const spec = BUILTIN_CODEC_SPECS[builtin];
  const expr = spec.encodeExpr(ctx, domain, cold);
  const type = ctx.tsTypes ? ": unknown" : "";
  if (!spec.encodeMayThrow) {
    out.push(`${ind}const ${result}${type} = ${expr};`);
    return;
  }
  const failure = cold
    ? `issues.push({ path:[...path], code:"custom", message:e instanceof Error ? e.message : "codec ${builtin} encode failed" }); return false;`
    : "return _FAIL;";
  out.push(`${ind}let ${result}${type};`);
  out.push(`${ind}try { ${result} = ${expr}; } catch${cold ? " (e)" : ""} { ${failure} }`);
}

export function emitBuiltinTransformExpr(
  ctx: EmitContext,
  builtin: BuiltinTransformId,
  inExpr: string,
  inIsUnknown = false,
): string {
  const sExpr = inIsUnknown && ctx.tsTypes ? `(${inExpr} as string)` : inExpr;
  return `${sExpr}.${BUILTIN_TRANSFORM_METHODS[builtin]}()`;
}

export function emitDomainEncoding(
  ctx: EmitContext,
  domain: IRNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  emitEncSubFn: (node: IRNode) => string,
): string {
  if (isNodePureIdentity(domain, ctx.analyzed.lazyDefs, "encode")) return expr;
  const fn = emitEncSubFn(domain);
  const value = ctx.v("_cdv");
  out.push(`${ind}const ${value} = ${fn}(${expr}${ctx.subDepthArg(domain, inLazy)});`);
  out.push(`${ind}if (${value} === _FAIL) throw new TypeError("Invalid codec domain encoding");`);
  return value;
}

export function emitBuiltinCodecStringifyExpr(
  ctx: EmitContext,
  node: CodecNode,
  expr: string,
  out: string[],
  ind: string,
  inLazy: boolean,
  cbs: BuiltinCodecStringifyCallbacks,
): string {
  return BUILTIN_CODEC_SPECS[node.builtin!].stringifyExpr(ctx, node, expr, out, ind, inLazy, cbs);
}
