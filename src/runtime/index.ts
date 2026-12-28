export { checkMultipleOf } from "../ir/numbers.ts";
// Resolve built-ins outside the source module transformed by the plugin.
export const intrinsics = globalThis;
export { matchTemplate } from "../ir/template-match.ts";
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
export { FORMAT_PATTERNS } from "../ir/format-regexes.ts";
export {
  validateIpv6,
  validateEmailDomain,
  validateHttpUrl,
  validateIsoCalendarDate,
  validateIsoDateTime,
  validateIsoTime,
} from "../ir/formats.ts";
export { deepEqual, hasUniqueItems, mergeIntersect } from "./equality.ts";
export {
  checkedJson,
  requireJsonText,
  runFactory,
  testPredicate,
  checkRecordKeyCount,
  claimRecordKey,
  describeType,
  matchesMime,
  escStr,
  stringifyJsonWire,
  shareUnchanged,
  setSafeProp,
} from "./helpers.ts";
export type { ErrResult, Issue, IssueCode, OkResult, PathSegment, Result } from "../core/result.ts";
export { ValidationError } from "../core/result.ts";
export {
  makeStandard,
  standardResult,
  type StandardIssue,
  type StandardProps,
  type StandardResult,
} from "../core/standard.ts";
export { jsonTarget } from "../core/json-schema-types.ts";

// Keep repeated V8 property checks small and independent of the input's prototype.
export function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
