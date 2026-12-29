import type { LiteralValue, TemplatePart } from "../../ir/ast.ts";
import { compileExpression } from "../../ir/regex.ts";

const IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

export function isValidIdent(key: string): boolean {
  return IDENT_RE.test(key);
}

export function propAccess(objVar: string, key: string): string {
  return isValidIdent(key) ? `${objVar}.${key}` : `${objVar}[${JSON.stringify(key)}]`;
}

export function objLiteralKey(key: string): string {
  if (key === "__proto__") return '["__proto__"]';
  return isValidIdent(key) ? key : JSON.stringify(key);
}

export function serializeLiteral(value: LiteralValue): string {
  return serializePrimitiveDefault(value);
}

export function serializePrimitiveDefault(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    if (Object.is(value, -0)) return "-0";
  }
  return JSON.stringify(value);
}

export function regexLiteral(source: string, flags: string): string {
  return `/${source}/${flags}`;
}

export function emitTemplatePart(part: TemplatePart): string {
  if (typeof part === "string") return JSON.stringify(part);
  if ("base" in part) {
    const fields = Object.entries(part.constraints).map(
      ([k, v]) => `${JSON.stringify(k)}:${serializePrimitiveDefault(v)}`,
    );
    return `{base:${emitTemplatePart(part.base)},constraints:{${fields.join(",")}}}`;
  }
  if ("anyOf" in part) return `{anyOf:[${part.anyOf.map(emitTemplatePart).join(",")}]}`;
  if ("parts" in part) return `{parts:[${part.parts.map(emitTemplatePart).join(",")}]}`;
  if ("min" in part) {
    return part.max === undefined
      ? `{min:${serializePrimitiveDefault(part.min)}}`
      : `{min:${serializePrimitiveDefault(part.min)},max:${serializePrimitiveDefault(part.max)}}`;
  }
  if ("expression" in part) return compileExpression(part.expression, regexLiteral);
  if ("source" in part) return regexLiteral(part.source, part.flags);
  return JSON.stringify(part);
}

const OBJ_TYPE_DECL =
  "type _Obj = { [key: string]: unknown; __proto__?: unknown; constructor?: unknown; toString?: unknown; valueOf?: unknown; hasOwnProperty?: unknown; isPrototypeOf?: unknown; propertyIsEnumerable?: unknown; toLocaleString?: unknown };";

export function emitTypeDeclarations(runtimeImport: string): string {
  return `import type { Issue as _Issue, Result as _Result } from ${JSON.stringify(runtimeImport)};\n${OBJ_TYPE_DECL}`;
}

export function emitLocalTypes(runtimeImport: string): string {
  const mod = JSON.stringify(runtimeImport);
  return `type _Issue = import(${mod}).Issue; type _Result<T> = import(${mod}).Result<T>; ${OBJ_TYPE_DECL}`;
}

function isIdentStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36;
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

/**
 * Scans emitted JS/TS statements for free identifier references while skipping
 * string literals, comments, member property accesses (`.ident`), and
 * object-literal / type-parameter labels (`{ ident:`, `, ident:`, `(ident:`).
 * Distinguishes spread (`...ident`) from member access (`.ident`).
 */
export function findUsedIdentifiers(
  lines: readonly string[],
  targets: readonly string[],
): ReadonlySet<string> {
  const wanted = new Set(targets);
  const found = new Set<string>();
  const src = lines.join("\n");
  const len = src.length;
  let i = 0;
  let prev = "";

  while (i < len && found.size < wanted.size) {
    const ch = src.charCodeAt(i);
    if (ch <= 32) {
      i++;
      continue;
    }
    if (ch === 34 || ch === 39) {
      const quote = ch;
      i++;
      while (i < len) {
        const c = src.charCodeAt(i++);
        if (c === 92) i++;
        else if (c === quote) break;
      }
      prev = '"';
      continue;
    }
    if (ch === 47 && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < len) {
          const lc = src.charCodeAt(i);
          if (lc === 10 || lc === 13 || lc === 0x2028 || lc === 0x2029) break;
          i++;
        }
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
        i += 2;
        continue;
      }
    }
    if (ch === 46 && src.charCodeAt(i + 1) === 46 && src.charCodeAt(i + 2) === 46) {
      prev = "...";
      i += 3;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i++;
      while (i < len && isIdentPart(src.charCodeAt(i))) i++;
      const ident = src.slice(start, i);
      if (wanted.has(ident) && prev !== ".") {
        let next = i;
        while (next < len && src.charCodeAt(next) <= 32) next++;
        const nextCh = src.charCodeAt(next);
        const isColon = nextCh === 58 || (nextCh === 63 && src.charCodeAt(next + 1) === 58);
        const isLabel = isColon && (prev === "{" || prev === "," || prev === "(");
        if (!isLabel) found.add(ident);
      }
      prev = "a";
      continue;
    }
    prev = src[i]!;
    i++;
  }
  return found;
}
