export const COMPILE_METHODS = [
  "is",
  "decode",
  "parse",
  "encode",
  "stringify",
  "validateStringify",
] as const;
export type CompileMethod = (typeof COMPILE_METHODS)[number];

export interface CompileSchemaOptions {
  /** Fail if this call reaches the interpreter, even without a plugin. */
  readonly strictAot?: boolean;
  /** Include Standard JSON Schema projections and their decoder. */
  readonly jsonSchema?: boolean;
  /** Restrict which AOT methods are emitted for minimal bundle size. Defaults to all methods. */
  readonly methods?: readonly CompileMethod[];
}

const ALL: ReadonlySet<CompileMethod> = new Set(COMPILE_METHODS);
export function selectedMethods(opts?: CompileSchemaOptions): ReadonlySet<CompileMethod> {
  if (opts?.methods === undefined) return ALL;
  if (!Array.isArray(opts.methods)) throw new TypeError("Expected an array of compile methods");
  const selected = new Set<CompileMethod>(opts.methods);
  for (const name of selected)
    if (!COMPILE_METHODS.includes(name))
      throw new TypeError(`Unknown compile method '${String(name)}'`);
  if (selected.has("parse") || opts.jsonSchema) selected.add("decode");
  return selected;
}
