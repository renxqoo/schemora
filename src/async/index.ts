import type { RefineOptions } from "../ir/options.ts";
import type { CompiledSchema } from "../ir/schema-types.ts";
import { standardResult, type StandardProps } from "../core/standard.ts";
import { ValidationError, type Result } from "../core/result.ts";

type Decoder<Out, In> = Pick<CompiledSchema<Out, In>, "decode" | "~standard">;
type Awaitable<T> = T | PromiseLike<T>;

/** Async work starts only after a successful synchronous decode. */
export interface AsyncSchema<Out, In = Out> {
  readonly decode: (input: unknown) => Promise<Result<Out>>;
  readonly parse: (input: unknown) => Promise<Out>;
  readonly "~standard": StandardProps<In, Out, true>;
  refine(
    predicate: (value: Out) => Awaitable<boolean>,
    options?: string | RefineOptions,
  ): AsyncSchema<Out, In>;
  transform<Next, Wire>(
    output: Decoder<Next, Wire>,
    convert: (value: Out) => Awaitable<Wire>,
  ): AsyncSchema<Next, In>;
}

function pipeline<Out, In>(decode: (input: unknown) => Promise<Result<Out>>): AsyncSchema<Out, In> {
  function chain<Next>(step: (value: Out) => Awaitable<Result<Next>>, opts?: RefineOptions) {
    return pipeline<Next, In>(async (input) => {
      const result = await decode(input);
      if (!result.ok) return result;
      try {
        return await step(result.value);
      } catch (error) {
        return {
          ok: false,
          issues: [
            {
              code: "custom",
              path: opts?.path ?? [],
              message:
                error instanceof Error
                  ? error.message
                  : (opts?.message ?? opts?.id ?? "Async operation failed"),
            },
          ],
        };
      }
    });
  }
  return {
    decode,
    async parse(input) {
      const res = await decode(input);
      if (!res.ok) throw new ValidationError(res.issues);
      return res.value;
    },
    "~standard": {
      version: 1,
      vendor: "schemora",
      async validate(input) {
        return standardResult(await decode(input));
      },
    },
    refine(predicate, options) {
      const opts =
        typeof options === "string"
          ? { message: options }
          : {
              ...options,
              ...(options?.path ? { path: Object.freeze([...options.path]) } : {}),
            };
      return chain<Out>(
        async (value) =>
          (await predicate(value))
            ? { ok: true, value }
            : {
                ok: false,
                issues: [
                  {
                    code: "custom",
                    path: opts?.path ?? [],
                    ...(opts.message !== undefined ? { message: opts.message } : {}),
                  },
                ],
              },
        opts,
      );
    },
    transform<Next, Wire>(output: Decoder<Next, Wire>, convert: (value: Out) => Awaitable<Wire>) {
      return chain<Next>(async (value) => output.decode(await convert(value)));
    },
  };
}

export function asyncSchema<Out, In>(source: Decoder<Out, In>): AsyncSchema<Out, In> {
  return pipeline(
    (input) =>
      new Promise((resolve) => {
        resolve(source.decode(input));
      }),
  );
}
