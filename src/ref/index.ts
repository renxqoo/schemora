import { ValidationError, type Issue, type Result } from "../core/result.ts";
import { DEFAULT_MAX_DEPTH, depthLimit } from "../ir/depth.ts";
import type {
  AnySchema,
  EncodableSchema,
  InferIn,
  InferOut,
  IsEncodable,
} from "../ir/schema-types.ts";
import { checkedJson, describeType } from "../runtime/helpers.ts";
import { decodeNode, encodeNode, validateDomainNode } from "./convert.ts";
import {
  compileFastDecode,
  compileFastEncode,
  compileFastIs,
  compileFastStringify,
  REF_FAIL,
} from "./fast-plan/index.ts";
import { refIsNode } from "./is.ts";
import { refStringifyNode } from "./stringify.ts";

export { DEFAULT_MAX_DEPTH };

export interface RefOptions {
  readonly maxDepth?: number;
}

const INITIAL_PASS_FAIL_MESSAGE = "Validation failed during the initial pass";

// Public typed Reference API.
// Every entry calls `depthLimit` first to validate `opts.maxDepth` and enforce the
// structural depth budget; `fast-plan` never compiles `lazy` or `usesDepth` nodes,
// so any compiled fast closure is independent of `maxDepth >= 1`.

export function refIs<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): value is InferOut<S> {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  const fast = compileFastIs(ir);
  if (fast !== null) return fast(value);
  return refIsNode(ir, value, 0, maxDepth);
}

export function refDecode<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): Result<InferOut<S>> {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  const fast = compileFastDecode(ir);
  if (fast !== null) {
    const fastVal = fast(value);
    if (fastVal !== REF_FAIL) return { ok: true, value: fastVal as InferOut<S> };
    const issues: Issue[] = [];
    decodeNode(ir, value, [], issues, 0, maxDepth);
    if (issues.length === 0) {
      issues.push({ path: [], code: "custom", message: INITIAL_PASS_FAIL_MESSAGE });
    }
    return { ok: false, issues };
  }
  const issues: Issue[] = [];
  const res = decodeNode(ir, value, [], issues, 0, maxDepth);
  if (!res.ok) return { ok: false, issues };
  return { ok: true, value: res.value as InferOut<S> };
}

export function refParse<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): InferOut<S> {
  const res = refDecode(schema, value, opts);
  if (!res.ok) throw new ValidationError(res.issues);
  return res.value;
}

export function refEncode<S extends EncodableSchema>(
  schema: S,
  value: InferOut<S>,
  opts?: RefOptions,
): IsEncodable<S> extends true ? Result<InferIn<S>> : never {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  const fast = compileFastEncode(ir);
  if (fast !== null) {
    const fastVal = fast(value);
    if (fastVal !== REF_FAIL) {
      return { ok: true, value: fastVal as InferIn<S> } as IsEncodable<S> extends true
        ? Result<InferIn<S>>
        : never;
    }
    const issues: Issue[] = [];
    encodeNode(ir, value, [], issues, 0, maxDepth);
    if (issues.length === 0) {
      issues.push({ path: [], code: "custom", message: INITIAL_PASS_FAIL_MESSAGE });
    }
    const out: Result<InferIn<S>> = { ok: false, issues };
    return out as IsEncodable<S> extends true ? Result<InferIn<S>> : never;
  }
  const issues: Issue[] = [];
  const res = encodeNode(ir, value, [], issues, 0, maxDepth);
  const out: Result<InferIn<S>> = res.ok
    ? { ok: true, value: res.value as InferIn<S> }
    : { ok: false, issues };
  return out as IsEncodable<S> extends true ? Result<InferIn<S>> : never;
}

export function refStringify<S extends AnySchema>(
  schema: S,
  value: InferOut<S>,
  opts?: RefOptions,
): string {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  const fast = compileFastStringify(ir);
  if (fast !== null) return fast(value);
  return refStringifyNode(ir, value, 0, maxDepth);
}

export function refValidateStringify<S extends AnySchema>(
  schema: S,
  value: unknown,
  opts?: RefOptions,
): Result<string> {
  const ir = schema.__ir;
  const maxDepth = depthLimit(ir, opts?.maxDepth);
  const fastIs = compileFastIs(ir);
  if (fastIs !== null ? fastIs(value) : refIsNode(ir, value, 0, maxDepth)) {
    const fastStr = compileFastStringify(ir);
    return checkedJson(() =>
      fastStr !== null ? fastStr(value) : refStringifyNode(ir, value, 0, maxDepth),
    );
  }
  const issues: Issue[] = [];
  validateDomainNode(ir, value, [], issues, 0, maxDepth);
  if (issues.length === 0) {
    issues.push({
      path: [],
      code: "invalid_type",
      expected: "valid domain value",
      received: describeType(value),
    });
  }
  return { ok: false, issues };
}
