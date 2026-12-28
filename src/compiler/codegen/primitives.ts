import type {
  BigIntNode,
  BlobNode,
  BooleanNode,
  DateNode,
  EnumNode,
  IRNode,
  LiteralNode,
  NeverNode,
  NullNode,
  NumberNode,
  StringNode,
  SymbolNode,
  Uint8ArrayNode,
  UndefinedNode,
  UnknownNode,
} from "../../ir/ast.ts";
import { BUILTIN_FORMAT_META, type BuiltinFormat } from "../../ir/format-patterns.ts";
import type { EmitContext } from "./context.ts";
import { serializeLiteral } from "./utils.ts";

export type ConditionPolarity = "fail" | "pass";

export type PrimitiveCheckNode =
  | StringNode
  | NumberNode
  | BooleanNode
  | BigIntNode
  | DateNode
  | BlobNode
  | Uint8ArrayNode
  | SymbolNode
  | NullNode
  | UndefinedNode
  | UnknownNode
  | NeverNode
  | LiteralNode
  | EnumNode;

export function emitFormatCondition(
  ctx: EmitContext,
  fmt: BuiltinFormat,
  expr: string,
  polarity: ConditionPolarity = "fail",
): string[] {
  const neg = polarity === "fail" ? "!" : "";
  const conds = [`${neg}${ctx.fmtName(fmt)}.test(${expr})`];
  const extra = BUILTIN_FORMAT_META[fmt].extraHelper;
  if (extra !== undefined) {
    conds.push(`${neg}${ctx.useHelper(extra)}(${expr})`);
  }
  return conds;
}

export function buildStringConds(
  ctx: EmitContext,
  node: StringNode,
  expr: string,
  polarity: ConditionPolarity,
): string[] {
  const fail = polarity === "fail";
  const neg = fail ? "!" : "";
  const conds: string[] = [`typeof ${expr} ${fail ? "!==" : "==="} "string"`];
  if (node.min !== undefined && node.max !== undefined && node.min === node.max) {
    conds.push(`${expr}.length ${fail ? "!==" : "==="} ${node.min}`);
  } else {
    if (node.min !== undefined) conds.push(`${expr}.length ${fail ? "<" : ">="} ${node.min}`);
    if (node.max !== undefined) conds.push(`${expr}.length ${fail ? ">" : "<="} ${node.max}`);
  }
  if (node.startsWith !== undefined) {
    conds.push(`${neg}${expr}.startsWith(${JSON.stringify(node.startsWith)})`);
  }
  if (node.endsWith !== undefined) {
    conds.push(`${neg}${expr}.endsWith(${JSON.stringify(node.endsWith)})`);
  }
  if (node.includes !== undefined) {
    conds.push(`${neg}${expr}.includes(${JSON.stringify(node.includes)})`);
  }
  if (node.format !== undefined) {
    conds.push(...emitFormatCondition(ctx, node.format, expr, polarity));
  }
  if (node.pattern !== undefined) {
    conds.push(`${neg}${ctx.reName(node.pattern)}.test(${expr})`);
  }
  return conds;
}

export function buildNumberConds(
  ctx: EmitContext,
  node: NumberNode,
  expr: string,
  polarity: ConditionPolarity,
): string[] {
  const fail = polarity === "fail";
  const neg = fail ? "!" : "";
  const conds: string[] = [`typeof ${expr} ${fail ? "!==" : "==="} "number"`];
  if (node.safeInt) {
    conds.push(`${neg}Number.isSafeInteger(${expr})`);
  } else if (node.int) {
    conds.push(
      ctx.targetEngine === "v8"
        ? `${expr} % 1 ${fail ? "!==" : "==="} 0`
        : `${neg}Number.isInteger(${expr})`,
    );
  } else if (node.finite) {
    conds.push(`${neg}Number.isFinite(${expr})`);
  } else {
    conds.push(`${fail ? "" : "!"}Number.isNaN(${expr})`);
  }
  if (node.min !== undefined) conds.push(`${expr} ${fail ? "<" : ">="} ${node.min}`);
  if (node.max !== undefined) conds.push(`${expr} ${fail ? ">" : "<="} ${node.max}`);
  if (node.exclusiveMin !== undefined) {
    conds.push(`${expr} ${fail ? "<=" : ">"} ${node.exclusiveMin}`);
  }
  if (node.exclusiveMax !== undefined) {
    conds.push(`${expr} ${fail ? ">=" : "<"} ${node.exclusiveMax}`);
  }
  if (node.multipleOf !== undefined) {
    conds.push(`${neg}${ctx.useHelper("checkMultipleOf")}(${expr}, ${node.multipleOf})`);
  }
  return conds;
}

export function buildBigIntConds(
  node: BigIntNode,
  expr: string,
  polarity: ConditionPolarity,
): string[] {
  const fail = polarity === "fail";
  const conds: string[] = [`typeof ${expr} ${fail ? "!==" : "==="} "bigint"`];
  if (node.min !== undefined) conds.push(`${expr} ${fail ? "<" : ">="} ${node.min.toString()}n`);
  if (node.max !== undefined) conds.push(`${expr} ${fail ? ">" : "<="} ${node.max.toString()}n`);
  return conds;
}

export function buildDateBoundsConds(
  node: DateNode,
  msExpr: string,
  polarity: ConditionPolarity,
): string[] {
  const fail = polarity === "fail";
  const conds: string[] = [`${fail ? "" : "!"}Number.isNaN(${msExpr})`];
  if (node.min !== undefined) conds.push(`${msExpr} ${fail ? "<" : ">="} ${node.min}`);
  if (node.max !== undefined) conds.push(`${msExpr} ${fail ? ">" : "<="} ${node.max}`);
  return conds;
}

export function buildBlobConds(
  ctx: EmitContext,
  node: BlobNode,
  expr: string,
  polarity: ConditionPolarity,
): string[] {
  const fail = polarity === "fail";
  const neg = fail ? "!" : "";
  const ctor = node.file ? "File" : "Blob";
  const conds: string[] = [
    `typeof ${ctor} ${fail ? "!==" : "==="} "function"`,
    fail ? `!(${expr} instanceof ${ctor})` : `${expr} instanceof ${ctor}`,
  ];
  if (node.minSize !== undefined) conds.push(`${expr}.size ${fail ? "<" : ">="} ${node.minSize}`);
  if (node.maxSize !== undefined) conds.push(`${expr}.size ${fail ? ">" : "<="} ${node.maxSize}`);
  if (node.mime !== undefined) {
    const mm = ctx.useHelper("matchesMime");
    const mimeConst = ctx.mimeListConst(node.mime);
    conds.push(`${neg}${mm}(${expr}.type, ${mimeConst})`);
  }
  return conds;
}

export function buildUint8ArrayConds(
  node: Uint8ArrayNode,
  expr: string,
  polarity: ConditionPolarity,
): string[] {
  const fail = polarity === "fail";
  const conds: string[] = [
    fail ? `!(${expr} instanceof Uint8Array)` : `${expr} instanceof Uint8Array`,
  ];
  if (node.min !== undefined) conds.push(`${expr}.byteLength ${fail ? "<" : ">="} ${node.min}`);
  if (node.max !== undefined) conds.push(`${expr}.byteLength ${fail ? ">" : "<="} ${node.max}`);
  return conds;
}

export function buildLiteralCond(
  node: LiteralNode,
  expr: string,
  polarity: ConditionPolarity,
): string {
  return `${expr} ${polarity === "fail" ? "!==" : "==="} ${serializeLiteral(node.value)}`;
}

export function buildEnumCond(node: EnumNode, expr: string, polarity: ConditionPolarity): string {
  if (node.values.length === 0) return polarity === "fail" ? "true" : "false";
  if (polarity === "fail") {
    return node.values.map((val) => `${expr} !== ${serializeLiteral(val)}`).join(" && ");
  }
  return `(${node.values.map((val) => `${expr} === ${serializeLiteral(val)}`).join(" || ")})`;
}

export function emitPrimitiveIsCheck(
  ctx: EmitContext,
  node: PrimitiveCheckNode,
  expr: string,
  out: string[],
  ind: string,
  failStmt: string,
): void {
  switch (node.kind) {
    case "string":
      out.push(`${ind}if (${buildStringConds(ctx, node, expr, "fail").join(" || ")}) ${failStmt}`);
      return;
    case "number":
      out.push(`${ind}if (${buildNumberConds(ctx, node, expr, "fail").join(" || ")}) ${failStmt}`);
      return;
    case "boolean":
      out.push(`${ind}if (typeof ${expr} !== "boolean") ${failStmt}`);
      return;
    case "bigint":
      out.push(`${ind}if (${buildBigIntConds(node, expr, "fail").join(" || ")}) ${failStmt}`);
      return;
    case "date": {
      out.push(`${ind}if (!(${expr} instanceof Date)) ${failStmt}`);
      const msVar = ctx.v("_ms");
      out.push(`${ind}const ${msVar} = ${expr}.getTime();`);
      out.push(`${ind}if (${buildDateBoundsConds(node, msVar, "fail").join(" || ")}) ${failStmt}`);
      return;
    }
    case "blob":
      out.push(`${ind}if (${buildBlobConds(ctx, node, expr, "fail").join(" || ")}) ${failStmt}`);
      return;
    case "uint8array":
      out.push(`${ind}if (${buildUint8ArrayConds(node, expr, "fail").join(" || ")}) ${failStmt}`);
      return;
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
      out.push(`${ind}if (${buildLiteralCond(node, expr, "fail")}) ${failStmt}`);
      return;
    case "enum":
      out.push(`${ind}if (${buildEnumCond(node, expr, "fail")}) ${failStmt}`);
      return;
    default: {
      const _: never = node;
      void _;
    }
  }
}

export function emitFastLeafPassExpr(ctx: EmitContext, node: IRNode, expr: string): string | null {
  switch (node.kind) {
    case "optional":
    case "readonly":
      return emitFastLeafPassExpr(ctx, node.inner, expr);
    case "string":
      return buildStringConds(ctx, node, expr, "pass").join(" && ");
    case "number":
      return buildNumberConds(ctx, node, expr, "pass").join(" && ");
    case "boolean":
      return `typeof ${expr} === "boolean"`;
    case "bigint":
      return buildBigIntConds(node, expr, "pass").join(" && ");
    case "date":
      if (node.min !== undefined || node.max !== undefined) return null;
      return `${expr} instanceof Date && ${buildDateBoundsConds(node, `${expr}.getTime()`, "pass").join(" && ")}`;
    case "blob":
      return buildBlobConds(ctx, node, expr, "pass").join(" && ");
    case "uint8array":
      return buildUint8ArrayConds(node, expr, "pass").join(" && ");
    case "literal":
      return node.value === undefined ? null : buildLiteralCond(node, expr, "pass");
    case "enum":
      return buildEnumCond(node, expr, "pass");
    default:
      return null;
  }
}
