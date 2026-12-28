import type { IRNode, ObjectNode } from "../../ir/ast.ts";
import { ESCAPE_FREE_FORMATS } from "../../ir/format-patterns.ts";
import { canAcceptUndefined, hasPropertyDefault, isSafePlainKey } from "../../ir/walk.ts";
import {
  escStr,
  isJsonSafeString,
  requireJsonText,
  stringifyJsonWire,
} from "../../runtime/helpers.ts";
import { compileFastEncode } from "./convert.ts";
import { REF_FAIL, type StrFn } from "./shared.ts";

const strCache = new WeakMap<IRNode, StrFn | null>();

export function compileFastStringify(node: IRNode): StrFn | null {
  const cached = strCache.get(node);
  if (cached !== undefined) return cached;
  strCache.set(node, null);
  const fn = buildFastStringify(node);
  strCache.set(node, fn);
  return fn;
}

function buildFastStringify(node: IRNode): StrFn | null {
  switch (node.kind) {
    case "string":
      return node.format !== undefined && ESCAPE_FREE_FORMATS.has(node.format)
        ? (v) => '"' + (v as string) + '"'
        : (v) => escStr(v as string);
    case "number":
      return node.finite
        ? (v) => "" + (v as number)
        : (v) => (Number.isFinite(v) ? "" + (v as number) : "null");
    case "boolean":
      return (v) => (v ? "true" : "false");
    case "date":
      return (v) => '"' + (v as Date).toISOString() + '"';
    case "null":
    case "undefined":
      return () => "null";
    case "enum": {
      if (node.values.every((x) => typeof x === "string")) {
        return node.values.every(isJsonSafeString)
          ? (v) => '"' + (v as string) + '"'
          : (v) => escStr(v as string);
      }
      if (node.values.every((x) => typeof x === "number" && Number.isFinite(x))) {
        return (v) => "" + (v as number);
      }
      return null;
    }
    case "literal": {
      if (typeof node.value === "bigint") return null;
      const s = JSON.stringify(node.value);
      return () => s;
    }
    case "optional":
    case "readonly":
    case "refine":
      return compileFastStringify(node.inner);
    case "nullable": {
      const inner = compileFastStringify(node.inner);
      return inner === null ? null : (v) => (v === null ? "null" : inner(v));
    }
    case "undefinable": {
      const inner = compileFastStringify(node.inner);
      return inner === null ? null : (v) => (v === undefined ? "null" : inner(v));
    }
    case "codec": {
      if (node.builtin !== undefined) {
        switch (node.builtin) {
          case "intString":
          case "numberString":
            return (v) => '"' + (v as number) + '"';
          case "isoDateTime":
          case "coerceDate":
            return (v) => '"' + (v as Date).toISOString() + '"';
          case "isoDate":
            return (v) => '"' + (v as Date).toISOString().slice(0, 10) + '"';
          case "bigintString":
          case "coerceBigInt":
            return (v) => '"' + (v as bigint).toString() + '"';
          case "stringBool":
            return (v) => (v ? '"true"' : '"false"');
          case "coerceInt":
          case "coerceNumber":
            return (v) => "" + (v as number);
          case "coerceBoolean":
            return (v) => (v ? "true" : "false");
          case "coerceString":
            return compileFastStringify(node.domain);
          case "jsonString": {
            const domEnc = compileFastEncode(node.domain);
            if (domEnc === null) return null;
            return (v) => {
              const d = domEnc(v);
              if (d === REF_FAIL) throw new TypeError("Invalid codec domain encoding");
              return stringifyJsonWire(d);
            };
          }
          default: {
            const _: never = node.builtin;
            void _;
            return null;
          }
        }
      }
      if (node.stringifyWireDirect !== undefined) {
        const direct = node.stringifyWireDirect;
        return (v) => requireJsonText(direct.call(undefined, v));
      }
      return null;
    }
    case "object": {
      if (node.extraKeys === "passthrough") return null;
      const props = node.props;
      if (props.length === 0) return () => "{}";
      const isFixed = (p: ObjectNode["props"][number]): boolean =>
        (!p.optional || hasPropertyDefault(p.schema)) && !canAcceptUndefined(p.schema, "domain");
      let fixed = 0;
      while (fixed < props.length && isFixed(props[fixed]!)) fixed++;
      if (fixed === 0) return null;
      const fns: StrFn[] = [];
      const keys: string[] = [];
      const prefixes: string[] = [];
      for (let i = 0; i < props.length; i++) {
        const p = props[i]!;
        if (i >= fixed && !isSafePlainKey(p.key)) return null;
        const fn = compileFastStringify(p.schema);
        if (fn === null) return null;
        fns.push(fn);
        keys.push(p.key);
        prefixes.push(`${i === 0 ? "{" : ","}${JSON.stringify(p.key)}:`);
      }
      if (fixed === props.length) {
        return (v) => {
          const o = v as Record<string, unknown>;
          let s = prefixes[0]! + fns[0]!(o[keys[0]!]);
          for (let i = 1; i < fixed; i++) s += prefixes[i]! + fns[i]!(o[keys[i]!]);
          return s + "}";
        };
      }
      const total = props.length;
      return (v) => {
        const o = v as Record<string, unknown>;
        let s = prefixes[0]! + fns[0]!(o[keys[0]!]);
        for (let i = 1; i < fixed; i++) s += prefixes[i]! + fns[i]!(o[keys[i]!]);
        const plain = Object.getPrototypeOf(o) === Object.prototype;
        for (let i = fixed; i < total; i++) {
          const k = keys[i]!;
          const val = o[k];
          if (val !== undefined && (plain || Object.hasOwn(o, k))) {
            s += prefixes[i]! + fns[i]!(val);
          }
        }
        return s + "}";
      };
    }
    case "array": {
      const row = node.item;
      if (
        typeof Bun !== "undefined" &&
        row.kind === "object" &&
        row.extraKeys !== "passthrough" &&
        row.props.length > 0 &&
        row.props.every(
          (p) =>
            !p.optional &&
            p.key !== "__proto__" &&
            !/^\d+$/.test(p.key) &&
            (p.schema.kind === "string" ||
              p.schema.kind === "number" ||
              p.schema.kind === "boolean" ||
              p.schema.kind === "enum" ||
              p.schema.kind === "null"),
        )
      ) {
        const rowKeys = row.props.map((p) => p.key);
        const kLen = rowKeys.length;
        return (v) => {
          const arr = v as readonly Record<string, unknown>[];
          const len = arr.length;
          const projected = new Array<unknown>(len);
          for (let i = 0; i < len; i++) {
            const r = arr[i]!;
            const obj: Record<string, unknown> = {};
            for (let j = 0; j < kLen; j++) {
              const k = rowKeys[j]!;
              obj[k] = r[k];
            }
            projected[i] = obj;
          }
          return JSON.stringify(projected);
        };
      }
      const itemStr = compileFastStringify(node.item);
      if (itemStr === null) return null;
      return (v) => {
        const arr = v as readonly unknown[];
        const len = arr.length;
        let s = "[";
        for (let i = 0; i < len; i++) {
          s += (i ? "," : "") + itemStr(arr[i]);
        }
        return s + "]";
      };
    }
    // Note: default/catch intentionally fall back to refStringifyNode (I3 escape-free safety).
    case "bigint":
    case "blob":
    case "uint8array":
    case "symbol":
    case "unknown":
    case "never":
    case "default":
    case "catch":
    case "tuple":
    case "record":
    case "map":
    case "set":
    case "instanceof":
    case "union":
    case "xor":
    case "conditional":
    case "intersection":
    case "transform":
    case "lazy":
    case "custom":
      return null;
    default: {
      const _: never = node;
      void _;
      return null;
    }
  }
}
