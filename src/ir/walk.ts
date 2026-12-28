// Compatibility barrel re-exporting IR traversal, static property, discriminator, and depth helpers.
export { isCustomWireBuiltin } from "./builtin-codecs.ts";
export { DEFAULT_MAX_DEPTH, depthLimit } from "./depth.ts";
export {
  discriminatorValues,
  findDiscriminator,
  objectBranch,
  unionDiscriminator,
  type Discriminator,
} from "./discriminator.ts";
export {
  canAcceptUndefined,
  canReturnSameRef,
  fieldMessage,
  hasPropertyDefault,
  isEncodableNode,
  isNodePureIdentity,
  isSafePlainKey,
  isUnconstrainedString,
} from "./properties.ts";
export { visitChildren, walkNodes } from "./traverse.ts";
