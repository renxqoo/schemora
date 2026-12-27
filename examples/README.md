# Schemora Examples

All examples run directly from the repository root after `bun run build`. In your own project, replace relative `../src/...` imports with `"schemora"`, `"schemora/async"`, `"schemora/audit"`, or `"schemora/unplugin"`.

| Example | What it demonstrates | Command |
| --- | --- | --- |
| [`01-basic-validation.ts`](./01-basic-validation.ts) | `s.object`, `decode` / `parse` / `is`, `InferIn` / `InferOut`, structured form errors (`flattenIssues`, `formatIssues`) | `bun run examples/01-basic-validation.ts` |
| [`02-codecs-and-events.ts`](./02-codecs-and-events.ts) | Built-in bidirectional codecs, custom `s.codec`, checked `.transform`, `s.discriminatedUnion`, `s.recursive`, `validateStringify` | `bun run examples/02-codecs-and-events.ts` |
| [`03-async-and-audit.ts`](./03-async-and-audit.ts) | `asyncSchema` pipeline, `toJsonSchema` / `fromJsonSchema`, `auditSchema`, `diffSchemas` | `bun run examples/03-async-and-audit.ts` |
| [`04-aot-cli/`](./04-aot-cli/run.ts) | Zero-plugin AOT codegen via the `schemora` CLI (`--v8` / `--bun`) | `bun run examples/04-aot-cli/run.ts` |
| [`05-bundler-aot/`](./05-bundler-aot/build.ts) | In-file `s.compile(..., { strictAot: true })` with `schemoraBunPlugin`, `mode === "aot"`, and minified gzip size | `bun run examples/05-bundler-aot/build.ts` |
| [`06-bun-backend-aot/`](./06-bun-backend-aot/build.ts) | Dual-layer Bun backend AOT (`schemoraBunPlugin` + `Bun.build` `compile: { aot: true }`) with JSON body, query codecs, multipart `s.file(...)` upload, `s.uint8Array`, and `asyncSchema` | `bun run examples/06-bun-backend-aot/build.ts` |
