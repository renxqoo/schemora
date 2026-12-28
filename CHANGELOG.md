# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- MIT `LICENSE`, standard npm package metadata, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, GitHub Actions CI/Release workflows, issue/PR templates, and runnable examples under `examples/`.
- Automatic `.ts` → `.js` relative import rewriting and verification for emitted `dist/**/*.d.ts` files in `scripts/build.ts` to guarantee compatibility with TypeScript 5.x consumers under `NodeNext`, `Node16`, and `Bundler`.
- Regression test verifying required-field `.refine()` callbacks never execute on inherited properties or array containers in either Ref or AOT mode.
- First-class Web binary & upload builders `s.file({ minSize, maxSize, mime })`, `s.blob({ minSize, maxSize, mime })`, and `s.uint8Array({ min, max, length })` with full Ref/AOT parity, MIME matching (exact, parameterized, and wildcard rules), `auditSchema`/`diffSchemas` support, and a dual-layer Bun backend AOT example (`examples/06-bun-backend-aot/`).

### Fixed
- Guarded `compileObjectIs` and `compileObjectConversion` in `src/ref/fast-plan/` so objects containing user callbacks (`.refine()`) verify prototype/own-property ownership and `Array.isArray` before executing field callbacks.
- Propagated escape-free taint (`allowEscapeFree = false`) across `default`/`catch` subtrees in AOT `emit-stringify` so non-escape-free fallback strings nested inside `nullable`, objects, arrays, tuples, records, unions, and lazy targets are always JSON-escaped.
- Restored `.trim()`/`.toLowerCase()`/`.toUpperCase()` on TypeScript-valid string-output schemas (`never`, `custom`, `lazy`) while guarding untyped non-string values safely across Ref, fast-plan, and AOT.
- Hardened `templateLiteral` validation and matching: `analyzeSchema` now validates inner `TemplatePattern` bounds/constraints, `matchTemplate` prevents negative `min` backtracking, and AOT template emission preserves non-finite numbers cleanly.
- Fixed in-file `decl-scan` dropping top-level `const` bindings containing the word `compile` in strings, enums, comments, or non-Schemora code by checking exact `CompileCallSite` byte-span overlap.
- Rejected `NaN` bounds uniformly with `RangeError` across all numeric, date, and size builders (`string`, `number.multipleOf`, `array`, `object`, `record`, `map`, `set`) and hardened fast-plan length checks against manual `NaN` IR nodes.
- Fixed `stringify`/`validateStringify` on non-encodable `intersection` schemas (using `mergeJsonStrings` instead of raw `JSON.stringify`) and on `object`/`record` fields whose `undefined`-domain codec encodes to a defined wire value.
- Prevented AOT cold-path `refine` replay from ever passing the internal `_FAIL` sentinel to user predicates when a flapping inner factory fails on replay.
- Fixed `auditSchema` skipping `transform.output` for `requireExplicitExtraKeys`/`checkEncodable` checks when `llm: true`.
- Fixed `tsconfig-paths` `exports` condition resolution to prefer ESM conditions (`import`, `node`, `default`) in declaration order before falling back to `require`.
- Fixed Bun AOT array-of-empty-objects `stringify` unused variable emission, disambiguated duplicate explicit recursive IDs in `toJsonSchema`, serialized `bigint` static defaults safely in JSON Schema output, and sanitized uncloneable causes on non-fatal Node worker diagnostics.
- Hardened `s.url()` with semantic WHATWG `URL` validation (`validateHttpUrl`) alongside strict HTTP/HTTPS lexical pre-filtering so malformed ports, unclosed IPv6 brackets, raw backslashes, control characters, and empty authorities are rejected while valid single-label hosts (e.g. `http://a`) are accepted.
- Restricted `s.json()`'s object branch to plain objects (`Object.prototype` or `null` prototype) via a pure-IR `plainObject` flag so `Date`, `Map`, `Set`, `RegExp`, `Uint8Array`, `Blob`, `File`, and custom class instances are rejected rather than coerced into `{}` in both Ref and zero-dep AOT.
- Projected wire-side JSON Schema accurately for all custom-wire built-in codecs and coercions (`s.codec.jsonString`, `s.codec.stringBool`, `s.coerce.*`) instead of emitting an empty `{}` schema.

### Changed
- Eliminated all architectural layer inversions and circular dependencies across `src/` (0 cycles across 105 files), splitting `src/core/utils.ts`, `src/runtime/mime.ts`, `src/ir/to-json-schema.ts`, and `src/schema/compile.ts`, deduplicating `src/ref/convert.ts` domain validation and format/codec registries, and trimming `schemora/audit`'s transitive JS bundle by ~13.6 KB (removing format/number/template/codegen dependencies).
- Removed 9 internal compatibility re-export barrels (`ir/nodes.ts`, `ir/walk.ts`, `ir/template.ts`, `ref/interpreter.ts`, `ref/fast-plan.ts`, `ref/helpers.ts`, `ref/result.ts`, `driver/compile-module.ts`, `driver/shared.ts`), unused `runtime/index.ts` exports, dead codegen helpers, and orphaned `bench/compiled-aot-only.ts`.
- Optimized both the AOT code generator (`src/compiler/codegen/emit.ts`) and the zero-`eval` Ref fast planner (`src/ref/fast-plan/`) for V8 (Node) and JSC (Bun), significantly improving object guards, decoding, cold-path error skipping, discriminated union dispatch, and JSON serialization.
- Removed the experimental `schemora/ai` subpath and `decodeNodePartial` from the core interpreter to keep the package surface focused and minimal.
- Simplified `schemora/errors` to English-only defaults with an optional custom `IssueFormatter` (`(issue) => string` or partial `IssueFormatterMap`), removing built-in `"zh-CN"` / `Locale` / `LocaleCatalog` / `ZH_CN_LOCALE` / `EN_LOCALE` exports and the unused `formatIssueFallback` export from `schemora/runtime`.

## [0.1.0] - 2026-12-27

### Added
- Core fluent schema builder `s` with `decode`, `parse`, `is`, `encode`, `stringify`, `validateStringify`, and `toJsonSchema`.
- Bidirectional built-in codecs (`s.codec.*`), coercions (`s.coerce.*`), custom `s.codec(...)`, and checked one-way `.transform(outputSchema, fn)`.
- Zero-`eval`, CSP-safe build-time AOT compiler (`schemora/compiler`), CLI (`schemora`), Bun plugin (`schemora/bun-plugin`), and Rollup/Vite/esbuild plugin (`schemora/unplugin`) with `strictAot` support.
- Standard Schema v1 (`~standard`) and Standard JSON Schema integration for forms and HTTP frameworks.
- JSON Schema Draft 2020-12 and 2019-09 import/export (`schemora/json-schema`), including `$ref`, `$dynamicRef`, `$recursiveRef`, `unevaluatedProperties`, and `unevaluatedItems`.
- Asynchronous validation pipeline (`schemora/async`), localized structured error formatters (`schemora/errors`), and static schema auditing / breaking-change diffing (`schemora/audit`).
- Structural recursion depth budgets (`min(maxDepth, floor(384 / L))`) and differential conformance suite (`Ref === AOT`).
