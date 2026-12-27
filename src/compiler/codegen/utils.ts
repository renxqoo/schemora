import type { LiteralValue } from "../../ir/nodes.ts";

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

export function sanitizeIdent(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_$]/g, "_");
  return /^[0-9]/.test(cleaned) || cleaned.length === 0 ? `_${cleaned}` : cleaned;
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
