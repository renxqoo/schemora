// Thin compatibility barrel preserving all historical public & internal exports.
export {
  DEFAULT_MAX_DEPTH,
  refDecode,
  refEncode,
  refIs,
  refParse,
  refStringify,
  refValidateStringify,
  type RefOptions,
} from "./index.ts";
export { refIsNode } from "./is.ts";
export { refStringifyNode } from "./stringify.ts";
