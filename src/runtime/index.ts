export { checkMultipleOf } from "../ir/numbers.ts";
// Resolve built-ins outside the source module transformed by the plugin.
export const intrinsics = globalThis;
export { matchTemplate } from "../ir/template.ts";
export {
  decodeCoerceBigInt,
  decodeCoerceBool,
  decodeCoerceDate,
  decodeCoerceNumber,
  decodeStringBool,
  isCoerceBigIntWire,
  isCoerceBoolWire,
  isCoerceDateWire,
  isCoerceIntWire,
  isCoerceNumberWire,
  isCoerceStringWire,
  isStringBoolWire,
} from "./codecs.ts";
export { extractDeps } from "../ir/deps.ts";
export {
  FORMAT_PATTERNS,
  validateIpv6,
  validateEmailDomain,
  validateHttpUrl,
  validateIsoCalendarDate,
  validateIsoDateTime,
  validateIsoTime,
} from "../ir/formats.ts";
export {
  checkedJson,
  requireJsonText,
  runFactory,
  testPredicate,
  checkRecordKeyCount,
  claimRecordKey,
  deepEqual,
  describeType,
  matchesMime,
  escStr,
  stringifyJsonWire,
  hasUniqueItems,
  mergeIntersect,
  shareUnchanged,
  setSafeProp,
} from "../ref/helpers.ts";
export type { ErrResult, Issue, IssueCode, OkResult, PathSegment, Result } from "../ref/result.ts";
export { ValidationError } from "../ref/result.ts";

import { formatIssueFallback, type Result } from "../ref/result.ts";

export interface StandardIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
}

export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardIssue[] };

export interface StandardProps<Input = unknown, Output = Input, Async extends boolean = false> {
  readonly version: 1;
  readonly vendor: "schemora";
  readonly validate: (
    value: unknown,
  ) => Async extends true ? Promise<StandardResult<Output>> : StandardResult<Output>;
  readonly types?: {
    readonly input: Input;
    readonly output: Output;
  };
}

export function makeStandard<Input = unknown, Output = Input>(
  decodeFn: (value: unknown) => Result<Output>,
): StandardProps<Input, Output> {
  return {
    version: 1,
    vendor: "schemora",
    validate(value: unknown): StandardResult<Output> {
      return standardResult(decodeFn(value));
    },
  };
}

export function standardResult<T>(result: Result<T>): StandardResult<T> {
  return result.ok
    ? { value: result.value }
    : {
        issues: result.issues.map((issue) => ({
          message: formatIssueFallback(issue),
          path: issue.path,
        })),
      };
}

// Keep repeated V8 property checks small and independent of the input's prototype.
export function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function jsonTarget(target: string): "draft-2020-12" | "llm-strict" {
  if (target === "draft-2020-12" || target === "llm-strict") return target;
  throw new RangeError(`Unsupported JSON Schema target '${target}'`);
}
