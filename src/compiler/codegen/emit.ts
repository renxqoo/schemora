import { depthLimit } from "../../ir/depth.ts";
import { FORMAT_PATTERNS } from "../../ir/format-patterns.ts";
import { patternSource } from "../../ir/regex.ts";
import type { AnySchema } from "../../ir/schema-types.ts";
import { walkNodes } from "../../ir/traverse.ts";
import { analyzeSchema, type AnalyzedSchema } from "../mid/analyze.ts";
import { EmitContext, ISSUE_TYPE, type EmitOptions } from "./context.ts";
import { emitColdFn, hasDistinctDomainCold, hasDistinctEncodeCold } from "./emit-cold.ts";
import { emitConvertFn } from "./emit-convert.ts";
import { emitIsFn } from "./emit-is.ts";
import { emitStringifyFn } from "./emit-stringify.ts";
import { emitTemplatePart, emitTypeDeclarations } from "./utils.ts";

export type { EmitOptions } from "./context.ts";

const GLOBAL_STICKY_RE = /[gy]/g;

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

function resultRet(ctx: EmitContext, valueType: string, known = valueType !== "unknown"): string {
  if (!ctx.tsTypes) return "";
  return known
    ? `: _Result<${valueType}>`
    : `: { readonly ok: true; readonly value: ${valueType} } | { readonly ok: false; readonly issues: readonly ${ISSUE_TYPE}[] }`;
}

function emitPreamble(
  ctx: EmitContext,
  analyzed: AnalyzedSchema,
  exportFns: boolean,
): { readonly lines: readonly string[]; readonly bindFnName?: string } {
  const lines: string[] = [];
  for (const fmt of [...ctx.usedFormats].sort()) {
    const re = FORMAT_PATTERNS[fmt];
    lines.push(`const ${ctx.fmtName(fmt)} = /${re.source}/${re.flags};`);
  }
  for (const i of [...ctx.usedRegexps].sort((a, b) => a - b)) {
    const re = analyzed.regexps[i]!;
    const reSym = ctx.sym(`re${i}`);
    if ("parts" in re) {
      const parts = `[${re.parts.map(emitTemplatePart).join(",")}]`;
      lines.push(`const ${reSym}_parts = ${parts}${ctx.tsTypes ? " as const" : ""};`);
      lines.push(
        `const ${reSym} = {test: (x${ctx.tsTypes ? ": string" : ""}) => ${ctx.useHelper("matchTemplate")}(${reSym}_parts,x)};`,
      );
    } else {
      lines.push(
        `const ${reSym} = /${patternSource(re)}/${re.flags.replace(GLOBAL_STICKY_RE, "")};`,
      );
    }
  }
  if (analyzed.deps.length === 0) return { lines };
  const bindFnName = exportFns ? `__bind_${ctx.name}_Deps` : ctx.sym("bindDeps");
  const exp = exportFns ? "export " : "";
  const fnType = ctx.tsTypes ? "((...args: unknown[]) => unknown)[]" : "";
  lines.push(`let ${ctx.sym("deps")}${ctx.tsTypes ? `: ${fnType}` : ""} = [];`);
  lines.push(
    `${exp}function ${bindFnName}(deps${ctx.tsTypes ? ": readonly unknown[]" : ""})${ctx.tsTypes ? ": void" : ""} { ${ctx.sym("deps")} = deps${ctx.tsTypes ? ` as ${fnType}` : ""}; }`,
  );
  return { lines, bindFnName };
}

/**
 * Emits natively scoped code fragments for one schema — zero regex renaming required!
 */
export function emitSchemaFragments(schema: AnySchema, opts: EmitOptions): SchemaFragment {
  const maxDepth = depthLimit(schema.__ir, opts.maxDepth);
  const analyzed = analyzeSchema(schema, {
    ...(opts.rejectReDoS !== undefined ? { rejectReDoS: opts.rejectReDoS } : {}),
  });
  const ctx = new EmitContext(analyzed, { ...opts, maxDepth });
  const exportFns = opts.exportFns !== false;
  const exp = exportFns ? "export " : "";
  const fnId = (prefix: string, sym: string) => (exportFns ? `${prefix}${ctx.name}` : ctx.sym(sym));
  const distinctEncodeCold =
    !ctx.includeDecode || hasDistinctEncodeCold(analyzed.root, analyzed.lazyDefs);

  const rootBodies: string[] = [];
  const fnNames: {
    is?: string;
    decode?: string;
    parse?: string;
    encode?: string;
    stringify?: string;
    validateStringify?: string;
    bindDeps?: string;
  } = {};

  const isRoot = ctx.sym("is_root");
  const paramUnknown = ctx.tsTypes ? "v: unknown" : "v";
  if (
    ctx.includeIs ||
    ctx.includeValidateStringify ||
    (ctx.includeDecode && analyzed.isPureIdentity)
  ) {
    rootBodies.push(emitIsFn(ctx, isRoot, analyzed.root, false));
  }
  if (ctx.includeIs) {
    const isFnName = fnId("is", "is_root");
    fnNames.is = isFnName;
    if (exportFns) {
      const isRet = ctx.tsTypes
        ? ctx.outTypeExpr !== "unknown"
          ? `: v is ${ctx.outTypeExpr}`
          : ": boolean"
        : "";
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
  const failureBody = (cold: string) =>
    `  const issues${ctx.tsTypes ? `: ${ISSUE_TYPE}[]` : ""} = [];\n` +
    `  ${cold}(v, [], issues);\n` +
    `  if (!issues.length) issues.push({ path: [], code: "custom", message: "Validation failed during the initial pass" });\n` +
    `  return { ok: false, issues };\n}`;

  let emittedColdRoot: string | undefined;
  if (ctx.includeDecode) {
    const decodeFnName = fnId("decode", "decode_root");
    fnNames.decode = decodeFnName;
    const pure = analyzed.isPureIdentity;
    const decRoot = ctx.sym("dec_root");
    const coldRoot = ctx.sym("cold_root");
    emittedColdRoot = coldRoot;
    if (!pure) rootBodies.push(emitConvertFn(ctx, decRoot, analyzed.root, "decode", false));
    rootBodies.push(emitColdFn(ctx, coldRoot, analyzed.root, "decode", false));

    const okCast =
      ctx.tsTypes && ctx.outTypeExpr !== "unknown" && !isRootOutUnknown
        ? ` as ${ctx.outTypeExpr}`
        : "";
    const fastPath = pure
      ? `  if (${isRoot}(v)) return { ok: true, value: v${okCast} };\n`
      : `  const r = ${decRoot}(v);\n  if (r !== _FAIL) return { ok: true, value: r${okCast} };\n`;
    rootBodies.push(
      `${exp}function ${decodeFnName}(${paramUnknown})${resultRet(ctx, ctx.outTypeExpr)} {\n` +
        fastPath +
        failureBody(coldRoot),
    );

    if (ctx.includeParse) {
      const parseFnName = fnId("parse", "parse_root");
      fnNames.parse = parseFnName;
      const errCls = ctx.useHelper("ValidationError");
      const parseRet = ctx.tsTypes ? `: ${ctx.outTypeExpr}` : "";
      rootBodies.push(
        `${exp}function ${parseFnName}(${paramUnknown})${parseRet} {\n` +
          `  const r = ${decodeFnName}(v);\n  if (!r.ok) throw new ${errCls}(r.issues);\n  return r.value;\n}`,
      );
    }
  }

  let emittedColdEncRoot: string | undefined;
  if (ctx.includeEncode && analyzed.isEncodable) {
    const encodeFnName = fnId("encode", "encode_root");
    fnNames.encode = encodeFnName;
    const encParam = ctx.tsTypes ? `v: ${ctx.outTypeExpr}` : "v";
    const encRet = resultRet(ctx, ctx.inTypeExpr);
    if (!distinctEncodeCold && fnNames.decode !== undefined) {
      const needsReadonlyCast =
        ctx.tsTypes &&
        ctx.inTypeExpr !== "unknown" &&
        ctx.outTypeExpr !== ctx.inTypeExpr &&
        walkNodes(analyzed.root, (n) => n.kind === "readonly", analyzed.lazyDefs);
      const cast = needsReadonlyCast ? ` as _Result<${ctx.inTypeExpr}>` : "";
      rootBodies.push(
        `${exp}function ${encodeFnName}(${encParam})${encRet} { return ${fnNames.decode}(v)${cast}; }`,
      );
    } else {
      const encRoot = ctx.sym("enc_root");
      const coldEncRoot = ctx.sym("coldEnc_root");
      emittedColdEncRoot = coldEncRoot;
      rootBodies.push(emitConvertFn(ctx, encRoot, analyzed.root, "encode", false));
      rootBodies.push(emitColdFn(ctx, coldEncRoot, analyzed.root, "encode", false));
      const okCast =
        ctx.tsTypes && ctx.inTypeExpr !== "unknown" && !isRootInUnknown
          ? ` as ${ctx.inTypeExpr}`
          : "";
      rootBodies.push(
        `${exp}function ${encodeFnName}(${encParam})${encRet} {\n` +
          `  const r = ${encRoot}(v);\n  if (r !== _FAIL) return { ok: true, value: r${okCast} };\n` +
          failureBody(coldEncRoot),
      );
    }
  }

  const strRoot = ctx.sym("str_root");
  if (ctx.includeStringify || ctx.includeValidateStringify) {
    rootBodies.push(emitStringifyFn(ctx, strRoot, analyzed.root, false));
  }
  if (ctx.includeStringify) {
    const stringifyFnName = fnId("stringify", "stringify_root");
    fnNames.stringify = exportFns ? stringifyFnName : strRoot;
    if (exportFns) {
      const strParam = ctx.tsTypes ? `v: ${ctx.outTypeExpr}` : "v";
      rootBodies.push(
        `export function ${stringifyFnName}(${strParam})${ctx.tsTypes ? ": string" : ""} { return ${strRoot}(v); }`,
      );
    }
  }

  if (ctx.includeValidateStringify) {
    const validateStringifyFnName = fnId("validateStringify", "validateStringify_root");
    fnNames.validateStringify = validateStringifyFnName;
    const distinctDomainCold = hasDistinctDomainCold(analyzed.root, analyzed.lazyDefs);
    let domainColdFn: string;
    if (!distinctDomainCold && emittedColdEncRoot !== undefined) {
      domainColdFn = emittedColdEncRoot;
    } else if (!distinctDomainCold && !distinctEncodeCold && emittedColdRoot !== undefined) {
      domainColdFn = emittedColdRoot;
    } else {
      const coldDomRoot = ctx.sym(distinctDomainCold ? "coldDom_root" : "coldEnc_root");
      rootBodies.push(emitColdFn(ctx, coldDomRoot, analyzed.root, "domain", false));
      domainColdFn = coldDomRoot;
    }
    const desc = ctx.useHelper("describeType");
    const vsRet = resultRet(ctx, "string", ctx.outTypeExpr !== "unknown");
    const issuesDecl = ctx.tsTypes ? `const issues: ${ISSUE_TYPE}[] = [];` : "const issues = [];";
    rootBodies.push(
      `${exp}function ${validateStringifyFnName}(${paramUnknown})${vsRet} {\n` +
        `  if (${isRoot}(v)) return ${ctx.useHelper("checkedJson")}(() => ${strRoot}(v));\n` +
        `  ${issuesDecl}\n  ${domainColdFn}(v, [], issues);\n` +
        `  if (issues.length === 0) issues.push({ path: [], code: "invalid_type", expected: "valid domain value", received: ${desc}(v) });\n` +
        `  return { ok: false, issues };\n}`,
    );
  }

  const { lines: preamble, bindFnName } = emitPreamble(ctx, analyzed, exportFns);
  if (bindFnName !== undefined) fnNames.bindDeps = bindFnName;
  const body = [preamble.join("\n"), ctx.constDecls.join("\n"), ...ctx.helperFns, ...rootBodies]
    .filter((s) => s.length > 0)
    .join("\n\n");

  return {
    body,
    usedHelpers: new Set<string>(ctx.usedHelpers),
    needsFailSentinel: ctx.usesFailSentinel,
    ...(bindFnName !== undefined ? { bindFnName } : {}),
    fnNames,
    analyzed,
  };
}

export function emitSchemaModule(schema: AnySchema, opts: EmitOptions): EmittedArtifact {
  const frag = emitSchemaFragments(schema, opts);
  const runtimeImport = opts.runtimeImport ?? "schemora/runtime";
  const header: string[] = [
    "// Generated by schemora AOT compiler — zero eval, CSP & Bun AOT safe.",
    'export const mode="aot";',
  ];
  if (frag.usedHelpers.size > 0) {
    const specs = [...frag.usedHelpers].sort().map((h) => `${h} as _${h}`);
    header.push(`import { ${specs.join(", ")} } from ${JSON.stringify(runtimeImport)};`);
  }
  if (opts.tsTypes) header.push(emitTypeDeclarations(runtimeImport));
  if (frag.needsFailSentinel) header.push("const _FAIL = Symbol();");

  return {
    code: `${[header.join("\n"), frag.body].filter((s) => s.length > 0).join("\n\n")}\n`,
    analyzed: frag.analyzed,
  };
}
