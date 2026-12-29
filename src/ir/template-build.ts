import type { IRNode, TemplatePart, TemplatePattern } from "./ast.ts";
import { FORMAT_PATTERNS } from "./format-regexes.ts";
import { escapeRegexLiteral, hasUnescapedTrailingDollar, scopedPattern } from "./regex.ts";

const BOOLEAN_RE = /^(?:true|false)$/;
const NON_NEG_BIGINT_RE = /^\d+$/;
const BIGINT_RE = /^-?\d+$/;
const NON_NEG_INT_RE = /^(?:0|[1-9]\d*)$/;
const INT_RE = /^-?(?:0|[1-9]\d*)$/;
const NON_NEG_NUM_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

export function templatePart(node: IRNode): TemplatePart {
  switch (node.kind) {
    case "literal":
      return String(node.value);
    case "enum":
      return { anyOf: node.values.map(String) };
    case "boolean":
      return BOOLEAN_RE;
    case "null":
      return "null";
    case "undefined":
      return "undefined";
    case "bigint": {
      const { meta: _meta, message: _message, ...constraints } = node;
      const base = node.min !== undefined && node.min >= 0n ? NON_NEG_BIGINT_RE : BIGINT_RE;
      return { base, constraints };
    }
    case "number": {
      const { meta: _meta, message: _message, ...constraints } = node;
      const positive = node.min !== undefined && node.min >= 0;
      const base = node.int
        ? positive
          ? NON_NEG_INT_RE
          : INT_RE
        : positive
          ? NON_NEG_NUM_RE
          : NUM_RE;
      return { base, constraints };
    }
    case "string": {
      const { pattern, meta: _meta, message: _message, ...constraints } = node;
      const { format, ...text } = constraints;
      const { min, max, ...content } = text;
      const { startsWith, endsWith, includes } = content;
      const hasText = startsWith !== undefined || endsWith !== undefined || includes !== undefined;
      const hasBounds = min !== undefined || max !== undefined;
      if (pattern) {
        const base = "parts" in pattern ? { parts: pattern.parts } : { expression: pattern };
        return hasText || hasBounds || format ? { base, constraints } : base;
      }
      if (format)
        return hasText || hasBounds ? { base: { format }, constraints: text } : { format };
      const base = { min: min ?? 0, ...(max === undefined ? {} : { max }) };
      return hasText ? { base, constraints: content } : base;
    }
    case "union":
      return { anyOf: node.options.map(templatePart) };
    case "optional":
    case "readonly":
      return templatePart(node.inner);
    default:
      throw new Error(`Unsupported IR node '${node.kind}' inside s.templateLiteral(...)`);
  }
}

// The regex projection is for JSON Schema, diagnostics and static analysis only.
export function source(part: TemplatePart, onRegex?: (src: string) => string): string {
  if (typeof part === "string") return escapeRegexLiteral(part);
  if ("base" in part) return source(part.base, onRegex);
  if ("parts" in part) return part.parts.map((p) => source(p, onRegex)).join("");
  if ("anyOf" in part) return `(?:${part.anyOf.map((p) => source(p, onRegex)).join("|")})`;
  if ("min" in part) {
    const min = Math.max(0, Math.ceil(part.min));
    const max = part.max !== undefined && part.max !== null ? Math.floor(part.max) : undefined;
    if (!Number.isFinite(min) || (max !== undefined && (Number.isNaN(max) || min > max)))
      return "(?!)";
    const maxStr = max !== undefined && Number.isFinite(max) ? String(max) : "";
    return `[\\s\\S]{${min},${maxStr}}`;
  }
  const re =
    "format" in part ? FORMAT_PATTERNS[part.format] : "expression" in part ? part.expression : part;
  let src = re.source;
  if (src.startsWith("^")) src = src.slice(1);
  if (hasUnescapedTrailingDollar(src)) src = src.slice(0, -1);
  if (onRegex !== undefined) src = onRegex(src);
  return `(?:${scopedPattern(re, src)})`;
}

export function templatePattern(parts: readonly TemplatePart[]): TemplatePattern {
  const body = "^" + parts.map((p) => source(p)).join("") + "$";
  return {
    parts,
    source: body,
    flags: "",
    toString: () => `/${body}/`,
  };
}
