// Internal dependency reconstruction for AOT modules. No interpreter imports.
import { withCodecs } from "../codecs/core.ts";
import { s as definitions } from "../ir/builders.ts";

export const s = withCodecs(definitions);
