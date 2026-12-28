import { formatIssueFallback, type Result } from "./result.ts";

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
