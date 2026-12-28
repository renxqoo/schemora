# Contributing to Schemora

Thank you for your interest in contributing to Schemora!

## Development Prerequisites

- **Runtime (consumer & integration targets)**: Node.js `>= 22.18` and Bun `>= 1.2`.
- **Contributor toolchain**: Full lint, format, and `--aot` check scripts (`bun check`, `bun lint`, `bun fmt`, `bun test --aot`) currently use Bun `1.5.0-canary` and TypeScript `7.x`. Standard `bun test`, `bun run build`, `bun run check:tsc`, and `bun run test:integration` work on both Bun and Node.

```sh
bun install --frozen-lockfile
```

## Repository Structure

| Path | Responsibility |
| --- | --- |
| `src/core/` | Zero-dependency primitives: result/issue types, Standard Schema adapter, safe object & JSON utilities |
| `src/ir/` | Immutable schema IR nodes, builders, prototypes, traversal, regex/number/format/MIME helpers, pure JSON Schema export |
| `src/runtime/` | AOT generated-code runtime helpers, equality/merge utilities, MIME matcher, built-in codec helpers |
| `src/codecs/` | Built-in bidirectional codecs (`s.codec.*`) and coercions (`s.coerce.*`) |
| `src/ref/` | Zero-`eval` reference interpreter (`index.ts`, `is.ts`, `convert.ts`, `stringify.ts`) and cached closure fast planner (`fast-plan/`) |
| `src/schema/` | Public fluent `s` builder namespace (`api.ts`), pure-IR schema entry (`index.ts`), and runtime `s.compile()` adapter (`compile.ts`) |
| `src/compiler/` | Static analysis (`mid/`), decision trees, escape-free analysis, and AOT JS/TS codegen (`codegen/`) |
| `src/driver/` | Build plugins (`bun-plugin`, `unplugin`), in-file `s.compile()` transformer, tsconfig path resolution, worker isolation |
| `src/json-schema/` | JSON Schema Draft 2020-12 / 2019-09 importer and exporter re-export |
| `src/async/`, `src/audit/`, `src/errors/`, `src/standard/` | Optional subpath modules |
| `test/conformance/` | Differential (`Ref === AOT`), property-based, and vendored JSON Schema conformance suites |
| `bench/` | Multi-library business benchmarks, bundle-size checks, rebuild leak checks, and HTTP soak tests |
| `examples/` | Minimal runnable examples for end users |

## Engineering Invariants

Before modifying validation, projection, codec, or codegen behavior, read [INVARIANTS.md](./INVARIANTS.md). Key rules:

1. **Ref === AOT parity**: Any accepted input, decoded output, error code, and issue path must match identically between the Ref interpreter and AOT-compiled output.
2. **Zero `eval` / zero `new Function` / browser-safe root**: Every file in `dist/` is audited during `bun run build`. Never introduce dynamic code evaluation or `node:*` imports in browser root bundles.
3. **Clean `.d.ts` output**: All relative specifiers in `dist/**/*.d.ts` must resolve with `.js` extensions (enforced automatically by `scripts/build.ts`).
4. **Property-based regression tests**: Every bug fix should include a minimal differential test covering both `Ref` and `AOT` under `test/conformance/`.

## Verification Commands

Run these checks before opening a pull request:

```sh
bun run build
bun run gen:fixtures     # required if codegen or fixture schemas changed
bun run check:tsc
bun run check
bun run check:aot
bun run lint
bun run fmt:check
bun test
bun run test:aot
bun run test:integration
```

For performance-sensitive changes in `src/compiler/` or `src/ref/`, also run:

```sh
bun run bench:compare:bun
bun run bench:compare:node
bun run bench:experience
bun run bench:deopt
bun run test:rebuild
```

## Pull Request Guidelines

- Keep PRs focused on a single bug fix, optimization, or feature.
- Update [CHANGELOG.md](./CHANGELOG.md) under `## [Unreleased]` for user-visible changes.
- Include benchmark numbers (command + runtime versions + before/after) for performance PRs.
- Do not commit `dist/`, `*.tgz`, or temporary scratch files.
