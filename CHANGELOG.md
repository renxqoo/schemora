# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- MIT `LICENSE`, standard npm package metadata, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, GitHub Actions CI/Release workflows, issue/PR templates, and runnable examples under `examples/`.
- Automatic `.ts` → `.js` relative import rewriting and verification for emitted `dist/**/*.d.ts` files in `scripts/build.ts` to guarantee compatibility with TypeScript 5.x consumers under `NodeNext`, `Node16`, and `Bundler`.
- Regression test verifying required-field `.refine()` callbacks never execute on inherited properties or array containers in either Ref or AOT mode.

### Fixed
- Guarded `compileObjectIs` and `compileObjectConversion` in `src/ref/fast-plan.ts` so objects containing user callbacks (`.refine()`) verify prototype/own-property ownership and `Array.isArray` before executing field callbacks.

### Changed
- Optimized both the AOT code generator (`src/compiler/codegen/emit.ts`) and the zero-`eval` Ref fast planner (`src/ref/fast-plan.ts`) for V8 (Node) and JSC (Bun), significantly improving object guards, decoding, cold-path error skipping, discriminated union dispatch, and JSON serialization.
- Removed the experimental `schemora/ai` subpath and `decodeNodePartial` from the core interpreter to keep the package surface focused and minimal.

## [0.1.0] - 2026-12-27

### Added
- Core fluent schema builder `s` with `decode`, `parse`, `is`, `encode`, `stringify`, `validateStringify`, and `toJsonSchema`.
- Bidirectional built-in codecs (`s.codec.*`), coercions (`s.coerce.*`), custom `s.codec(...)`, and checked one-way `.transform(outputSchema, fn)`.
- Zero-`eval`, CSP-safe build-time AOT compiler (`schemora/compiler`), CLI (`schemora`), Bun plugin (`schemora/bun-plugin`), and Rollup/Vite/esbuild plugin (`schemora/unplugin`) with `strictAot` support.
- Standard Schema v1 (`~standard`) and Standard JSON Schema integration for forms and HTTP frameworks.
- JSON Schema Draft 2020-12 and 2019-09 import/export (`schemora/json-schema`), including `$ref`, `$dynamicRef`, `$recursiveRef`, `unevaluatedProperties`, and `unevaluatedItems`.
- Asynchronous validation pipeline (`schemora/async`), localized structured error formatters (`schemora/errors`), and static schema auditing / breaking-change diffing (`schemora/audit`).
- Structural recursion depth budgets (`min(maxDepth, floor(384 / L))`) and differential conformance suite (`Ref === AOT`).
