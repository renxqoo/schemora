import type { IRNode, ObjectNode, ObjectPropDef } from "../../ir/ast.ts";
import {
  canAcceptUndefined,
  hasPropertyDefault,
  isNodePureIdentity,
  isSafePlainKey,
  mayObjectExceedMaxProps,
} from "../../ir/properties.ts";
import type { EmitContext } from "./context.ts";

export function isFastScalar(node: IRNode, side: "wire" | "domain"): boolean {
  switch (node.kind) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "date":
    case "symbol":
    case "null":
    case "enum":
      return true;
    case "literal":
      return node.value !== undefined;
    case "readonly":
    case "nullable":
      return isFastScalar(node.inner, side);
    case "optional":
    case "default":
    case "catch":
      return side === "domain" && isFastScalar(node.inner, side);
    default:
      return false;
  }
}

export function isExpensiveScalar(node: IRNode): boolean {
  while (
    node.kind === "readonly" ||
    node.kind === "nullable" ||
    node.kind === "optional" ||
    node.kind === "default" ||
    node.kind === "catch"
  ) {
    node = node.inner;
  }
  return node.kind === "string" && (node.pattern !== undefined || node.format !== undefined);
}

export interface IndexedObjectProp {
  readonly index: number;
  readonly prop: ObjectPropDef;
}

export interface ObjectLayoutPlan {
  readonly activeProps: readonly IndexedObjectProp[];
  readonly hasSafeProps: boolean;
  readonly preReqCheap: readonly IndexedObjectProp[];
  readonly postProps: readonly IndexedObjectProp[];
  readonly ownReqKeys: readonly string[];
  readonly needsPlainVar: boolean;
  readonly preloadedProp: IndexedObjectProp | undefined;
}

function isRequiredNoDefault(prop: ObjectPropDef, side: "wire" | "domain"): boolean {
  const defaulted = hasPropertyDefault(prop.schema);
  return side === "wire" ? !prop.optional && !defaulted : !prop.optional || defaulted;
}

/**
 * Shared V8 plain-prototype object field planner for `is`, `decode`, and `encode`.
 * Preserves V8 CheckMaps preloading before `Object.getPrototypeOf` and exact own-key checks.
 */
export function planObjectLayout(
  node: ObjectNode,
  side: "wire" | "domain",
  skipKey?: string,
  extraOwnKeys?: readonly string[],
  lazyDefs?: ReadonlyMap<string, IRNode>,
): ObjectLayoutPlan {
  const activeProps: IndexedObjectProp[] = [];
  for (let pi = 0; pi < node.props.length; pi++) {
    const prop = node.props[pi]!;
    if (prop.key === skipKey) continue;
    activeProps.push({ index: pi, prop });
  }

  const hasSafeProps =
    activeProps.some(({ prop }) => isSafePlainKey(prop.key)) ||
    (extraOwnKeys !== undefined && extraOwnKeys.some((k) => isSafePlainKey(k)));

  if (!hasSafeProps) {
    return {
      activeProps,
      hasSafeProps: false,
      preReqCheap: [],
      postProps: activeProps,
      ownReqKeys: [],
      needsPlainVar: false,
      preloadedProp: undefined,
    };
  }

  const preReqCheap: IndexedObjectProp[] = [];
  const postProps: IndexedObjectProp[] = [];
  const ownReqKeys: string[] = [];
  if (extraOwnKeys !== undefined) {
    for (const k of extraOwnKeys) {
      if (isSafePlainKey(k)) ownReqKeys.push(k);
    }
  }
  let needsPlainVar = false;
  const identityMode = side === "wire" ? "decode" : "encode";

  for (const entry of activeProps) {
    const { prop } = entry;
    const safe = isSafePlainKey(prop.key);
    if (isRequiredNoDefault(prop, side) && safe && !canAcceptUndefined(prop.schema, side)) {
      ownReqKeys.push(prop.key);
      if (
        isFastScalar(prop.schema, side) &&
        !isExpensiveScalar(prop.schema) &&
        (lazyDefs === undefined || isNodePureIdentity(prop.schema, lazyDefs, identityMode))
      ) {
        preReqCheap.push(entry);
      } else {
        postProps.push(entry);
      }
    } else {
      if (safe) needsPlainVar = true;
      postProps.push(entry);
    }
  }

  // Pre-load one safe required prop before Object.getPrototypeOf so V8 emits CheckMaps first.
  const preloadedProp =
    preReqCheap.length === 0
      ? postProps.find(({ prop }) => isSafePlainKey(prop.key) && isRequiredNoDefault(prop, side))
      : undefined;

  return {
    activeProps,
    hasSafeProps: true,
    preReqCheap,
    postProps,
    ownReqKeys,
    needsPlainVar,
    preloadedProp,
  };
}

export function emitRejectUnknown(
  ctx: EmitContext,
  node: ObjectNode,
  keysVar: string,
  out: string[],
  ind: string,
  failStmt: string,
): void {
  const key = ctx.v("_key");
  const names = node.props.map((p) => p.key);
  if (names.length === 0) {
    out.push(`${ind}if(${keysVar}.length) ${failStmt}`);
    return;
  }
  let condition = names.map((k) => `${key}!==${JSON.stringify(k)}`).join("&&");
  if (names.length > 8) {
    const set = ctx.v("_set");
    out.push(`${ind}const ${set}=new Set(${JSON.stringify(names)});`);
    condition = `!${set}.has(${key})`;
  }
  out.push(`${ind}for(const ${key} of ${keysVar})if(${condition}) ${failStmt}`);
}

/**
 * Count projected keys without replaying converters. A hidden declared
 * field becomes enumerable, just like a default materialized on decode.
 * Self-contained: declares `Object.keys(objVar)` lazily when `keysVar` is omitted.
 */
export function emitObjectBounds(
  ctx: EmitContext,
  node: ObjectNode,
  objVar: string,
  out: string[],
  ind: string,
  cold: boolean,
  keysVar?: string,
): void {
  const needsMin = node.extraKeys === "strip" && node.minProps !== undefined && node.minProps > 0;
  const needsMax = mayObjectExceedMaxProps(node);
  if (!needsMin && !needsMax) return;

  const message = node.message !== undefined ? `, message: ${JSON.stringify(node.message)}` : "";
  const check = (terms: string[], op: "<" | ">", limit: number) => {
    const code = op === "<" ? "too_small" : "too_big";
    const expected = op === "<" ? ">=" : "<=";
    const fail = cold
      ? `{ issues.push({ path:[...path], code:"${code}", expected:"${expected} ${limit} keys"${message} }); return false; }`
      : "return _FAIL;";
    out.push(`${ind}if (${terms.join(" + ") || "0"} ${op} ${limit}) ${fail}`);
  };
  const has = (key: string) => ctx.hasOwn(objVar, JSON.stringify(key));
  const terms = node.props.map((p) => {
    const present = !p.optional || hasPropertyDefault(p.schema) ? "true" : has(p.key);
    if (node.extraKeys !== "passthrough") {
      return present === "true" ? "1" : `(${present} ? 1 : 0)`;
    }
    return `(${present} && !Object.prototype.propertyIsEnumerable.call(${objVar}, ${JSON.stringify(p.key)}) ? 1 : 0)`;
  });
  if (node.extraKeys === "passthrough") {
    let ks = keysVar;
    if (ks === undefined) {
      ks = ctx.v("_ks");
      out.push(`${ind}const ${ks} = Object.keys(${objVar});`);
    }
    terms.unshift(`${ks}.length`);
  }
  if (needsMin && node.minProps !== undefined) check(terms, "<", node.minProps);
  if (needsMax && node.maxProps !== undefined) check(terms, ">", node.maxProps);
}
