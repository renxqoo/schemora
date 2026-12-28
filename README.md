# Schemora

[![CI](https://github.com/renxqoo/schemora/actions/workflows/ci.yml/badge.svg)](https://github.com/renxqoo/schemora/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Zero eval / CSP-safe](https://img.shields.io/badge/CSP-zero%20eval%20%2F%20new%20Function-brightgreen.svg)](#compile-for-production)
[![Standard Schema v1](https://img.shields.io/badge/Standard%20Schema-v1-informational.svg)](#handle-errors-and-asynchronous-work)

Schemora validates TypeScript data, converts bidirectionally between wire and domain values, and optionally compiles schemas ahead-of-time (AOT) into zero-`eval` JavaScript modules. The same schema runs directly in Bun, Node.js, browsers, and strict-CSP edge runtimes.

## Highlights

- **Zero `eval` / zero `new Function`**: Safe under strict CSP, Cloudflare Workers, and browsers—audited on every build.
- **Fast without a build plugin, faster with AOT**: Cached closure execution in Ref mode, plus optional build-time AOT (`1.1 KB` gzip per order decoder, `< 1 ms` cold start).
- **Bidirectional codecs**: Built-in `s.codec.*` (`intString`, `isoDateTime`, `bigintString`, `jsonString`) and custom `s.codec(...)` with symmetric `decode`, `encode`, and checked `validateStringify`.
- **Full ecosystem interop**: Native [Standard Schema v1](https://standardschema.dev/) (`~standard`), JSON Schema Draft 2020-12 / 2019-09 import & export, async pipelines, and static schema auditing / breaking-change diffing.
- **Hardened by design**: Own-property enforcement (rejects prototype-inherited keys and arrays masquerading as objects), null-prototype error maps, and structural recursion depth budgets.

## Benchmark snapshot

3-round alternating medians on Apple M4 (Node `26.9` / Bun `1.5`), plus 4-field browser bundle size (`bench:experience`). Lower is better. See [bench/RESULTS.md](./bench/RESULTS.md) for all 17 workloads and HTTP throughput.

| Metric | Schemora AOT | Schemora Ref | ArkType | Zod | Valibot |
| --- | ---: | ---: | ---: | ---: | ---: |
| Browser bundle (gzip) | **1.1 KB** | 22.0 KB | 130.8 KB | 24.6 KB | 1.8 KB |
| Cold start (Node / Bun) | **0.31 / 0.86 ms** | 2.30 / 2.43 ms | 14.58 / 16.66 ms | 4.07 / 5.06 ms | 0.60 / 1.19 ms |
| `order.decode` (Node / Bun) | **26.9 / 20.0 ns** | 107.9 / 43.2 ns | 37.9 / 27.3 ns | 187.4 / 105.5 ns | 169.2 / 127.6 ns |
| `checkout.decode` (Node / Bun) | **71.9 / 69.1 ns** | 841.1 / 304.5 ns | 229.5 / 105.2 ns | 2,618 / 1,554 ns | 2,240 / 1,683 ns |
| `checkout.reject` (Node / Bun) | **182 / 125 ns** | 3,283 / 1,957 ns | 483 / 178 ns | 3,162 / 1,726 ns | 2,361 / 1,707 ns |

## Installation & first request

```sh
npm install schemora
# or
bun add schemora
```

<details>
<summary>Installing from a local checkout</summary>

```sh
bun install --frozen-lockfile && bun run build && bun pm pack
npm install ./schemora-0.1.0.tgz   # or: bun add ./schemora-0.1.0.tgz
```

</details>

Start with `decode`. It accepts unknown input and returns either a typed value or a list of issues. You can use the same schema in a form and an HTTP handler with no build plugin. See [examples/](./examples/README.md) for runnable end-to-end scripts.

```ts
import { s, flattenIssues } from "schemora";

const Order = s.object({
  email: s.email(),
  qty: s.codec.intString({ min: 1 }),
});

const result = Order.decode({ email: "user@example.org", qty: "3" });
if (result.ok) {
  console.log(result.value.qty); // 3, a number
} else {
  console.log(flattenIssues(result.issues).fieldErrors.qty);
}
```

Use `Order.parse(input)` if invalid configuration should throw a `ValidationError`. For a form, handle `result.ok` without a try/catch. `Order.mode` is `"ref"`. You can add [build-time compilation](#compile-for-production) later.

## Choose an operation

`InferIn<typeof Order>` describes the submitted fields, including a string quantity. `InferOut<typeof Order>` describes the value after validation, including a numeric quantity. `Order.is` checks that numeric value directly. `Order.encode` converts it back to a string.

| Operation | Input | Result |
| --- | --- | --- |
| `schema.decode(value)` | Unknown wire data | `{ ok: true, value }` or `{ ok: false, issues }` |
| `schema.parse(value)` | Unknown wire data | Domain value or a thrown `ValidationError` |
| `schema.is(value)` | Unknown domain data | Boolean type guard, without conversion |
| `schema.encode(value)` | Domain value | Wire result for reversible schemas |
| `schema.validateStringify(value)` | Unknown domain data | Checked JSON text or issues |
| `schema.stringify(value)` | Trusted domain value | JSON text, may throw |
| `schema.toJsonSchema(options)` | Projection options | JSON Schema for the wire or domain side |

A checked serializer validates the domain and checks JSON syntax. A direct serializer must return a string. Failed nested codec conversions return a serialization issue. Trusted serialization throws if it cannot select a union branch within the recursion budget. Custom codec callbacks remain responsible for the meaning of their wire values. Use a codec such as `s.codec.bigintString()` for values that JSON cannot represent directly.

## Presence, projection and conversion

- `s.int()` accepts JavaScript integers outside the safe range. Use `s.safeInt({ min: 0 })` for amounts in cents and `s.codec.bigintString()` for larger integer IDs. Raw JSON numbers can lose precision before a validator receives them.
- Objects strip undeclared fields by default. Use `.strict()` to reject them or `.passthrough()` to preserve them. Extra keys are enumerable own string keys. Declared own fields are read even when non-enumerable. Property count limits apply to both the input and the projected output.
- `.optional()` permits a missing field. `.undefinable()` accepts an explicit `undefined`. `.nullable()` accepts `null`.
- `.default(value)` supplies an output value for missing or undefined input. An outer refinement or transformation still runs. `.partial()` removes field defaults so an empty patch stays empty. With exact optional property types, a patch accepts explicit `undefined` only when the remaining field schema accepts it.
- `.pick()`, `.omit()`, `.extend()` and `.merge()` derive new object schemas. Replacing or removing the last one-way field restores `encode`. A record with enum keys permits a subset of those keys. If two keys convert to the same name, decoding, encoding and serialization reject the record to prevent data loss.
- An intersection recursively combines compatible projections. Conflicting values produce an issue at the conflicting path. Use `.merge()` to explicitly override a field definition.
- Web binary and upload payloads have first-class builders: `s.file({ minSize, maxSize, mime })`, `s.blob({ minSize, maxSize, mime })`, and `s.uint8Array({ min, max, length })`. MIME rules accept exact types (`"image/png"`), wildcards (`"image/*"`), or arrays of rules, matching `Blob.type` case-insensitively and ignoring optional parameters when the rule has none.

```ts
import { s } from "schemora";

const Length = s.string().trim().transform(s.int({ min: 1 }), text => text.length);
console.log(Length.decode(" hi ")); // { ok: true, value: 2 }
console.log(Length.decode(" ").ok); // false
console.log(Length.is("hi")); // false
console.log(Length.encode); // undefined

const Counter = s.codec({
  name: "counter",
  wire: s.string({ pattern: /^n-[0-9]+$/ }),
  domain: s.safeInt({ min: 0 }),
  decode: text => Number(text.slice(2)),
  encode: n => "n-" + n,
});
console.log(Counter.parse("n-15")); // 15
console.log(Counter.encode(15)); // { ok: true, value: "n-15" }
```

`transform(outputSchema, convert)` sends the converter result through the output schema. A custom codec connects the decoded value of its wire schema to the input of its domain schema. The reverse callback connects those same two types in reverse order. Built-in conversions are available under `s.codec` and `s.coerce`.

## Handle errors and asynchronous work

```ts
import { s, formatIssues } from "schemora";
import { asyncSchema } from "schemora/async";

const User = s.object({ email: s.email() });
const reserved = new Set(["admin@example.org"]);
const Available = asyncSchema(User).refine(
  user => Promise.resolve(!reserved.has(user.email)),
  { message: "Email already registered", path: ["email"] },
);

const response = await Available.decode({ email: "admin@example.org" });
if (!response.ok) console.log(formatIssues(response.issues));
```

`asyncSchema` accepts a schema or a compiled decoder. Failed input validation skips asynchronous work. Each step can `refine` or `transform` its predecessor. Await `decode` or `parse`. Sync schemas, async schemas and compiled decoders also expose Standard Schema validation through `~standard`.

Issues retain string and numeric path segments. `formatIssues`, `summarizeIssues`, `flattenIssues` and `treeifyIssues` default to English messages (honoring inline `message` overrides) and accept custom formatters. Paths such as `rows[0]["x.y"]` keep literal dots distinct from nested fields.

## Report a form error at the right field

A field message on a built-in numeric or date codec covers malformed wire input and domain bounds. Nested paths retain array indices. The same formatter works with generated decoders.

```ts
import { s, flattenIssues, formatIssues } from "schemora";

const Checkout = s.object({
  items: s.array(s.object({
    qty: s.codec.intString({ min: 1, message: "Quantity must be a positive integer" }),
  }), { min: 1 }),
});
const result = Checkout.decode({ items: [{ qty: "2" }, { qty: "x" }] });
if (!result.ok) {
  const { fieldErrors } = flattenIssues(result.issues);
  console.log(fieldErrors["items[1].qty"]); // ["Quantity must be a positive integer"]
  console.log(formatIssues(result.issues)); // ["items[1].qty Quantity must be a positive integer"]
}
```

`flattenIssues` groups errors by the complete `formatPath` key. Root errors are in `formErrors`. For dynamic fields use `fieldErrors[formatPath(["items", index, "qty"])]`. A field literally named `a.b` has the key `["a.b"]`. The path `a.b` addresses two nested fields. `treeifyIssues` keeps named fields in `properties` and array indices in `items`. All error lookup tables have null prototypes, so an absent field called `constructor` returns `undefined`.

For event routing, `s.discriminatedUnion("kind", branches)` requires distinct literal or enum values for the named field. Missing and unknown tags point to that field. Use `s.union(branches)` for overlapping alternatives. The interpreter caches only the dispatch table for a schema. Changes to input values are observed on each call.

## Compile for production

```ts
import { s } from "schemora";

const Event = s.object({ at: s.codec.isoDateTime(), count: s.int() });
export const Actions = s.compile(Event);
export const Guard = s.compile(Event, { methods: ["is"] });
export const Adapter = s.compile(Event, { jsonSchema: true });
console.log(Actions.mode); // "ref" when run directly, "aot" after transformation
```

Check `Actions.mode` on the object your application actually calls. The original schema always runs in `"ref"`. A transformed plan reports `"aot"` even if `methods` is empty. Standalone generated modules export `mode` with the value `"aot"`.

- Use `s.compile(Event, { strictAot: true })` when a fallback is unacceptable. A missed transformation throws as soon as this expression executes, including when a plugin was never installed.
- Set `strictAot: true` **on the plugin** to also stop the build when a detected call cannot be compiled. Direct schema calls remain available.
- `methods` controls which functions are emitted. `parse` includes `decode`. `decode` includes `~standard`. A one-way transform has no encoder.
- `jsonSchema: true` includes `decode` and Standard JSON Schema projections for `draft-2020-12` and `llm-strict`. AOT precomputes these projections. Unsupported targets throw.

```ts
import { schemoraBunPlugin } from "schemora/bun-plugin";
import { schemoraVitePlugin, schemoraEsbuildPlugin } from "schemora/unplugin";

export const bunPlugin = schemoraBunPlugin({ strictAot: true });
export const vitePlugin = schemoraVitePlugin({ strictAot: true });
export const esbuildPlugin = schemoraEsbuildPlugin({ strictAot: true });
```

Use the matching plugin in the bundler's `plugins` array. Vite and Rollup share an implementation. For a standalone Bun native executable with both Schemora AOT and Bun AOT active, pass `compile: { outfile, aot: true }` and `plugins: [schemoraBunPlugin({ strictAot: true })]` to `Bun.build(...)` (the `bun compile` CLI alone does not execute JS plugins; when invoking `bun compile` directly, pre-generate `.gen.ts` with the `schemora` CLI first). A module-level initializer or direct default export can be compiled. A runtime factory may capture different values per call. Use `strictAot` to fail the build if a detected call cannot be compiled. Use immutable configuration and side-effect-free module initializers. Local mutable bindings and detected property assignments prevent static evaluation. Build only trusted schema modules. Generated validators use no runtime `eval` or `new Function`. Custom callbacks still require their original dependencies. A callback that uses schema methods such as `parse` keeps the executable runtime in the bundle.

For a separate generated module, export schemas from `order.schema.ts` and run the installed CLI. It uses Node by default. In a Bun-only project, run `bun run --bun schemora order.schema.ts order.gen.ts --bun`. The runtime flag before the command chooses the executable. The trailing `--bun` or `--v8` selects the target for generated code. An exported `Order` or `OrderSchema` produces functions such as `isOrder`, `decodeOrder` and `parseOrder`. Bundler plugins also support `./order.schema.ts?aot`.

```sh
schemora order.schema.ts order.gen.ts --v8
schemora --help
```

## Importing JSON Schema

`fromJsonSchema` returns an executable `Schema<unknown>`. Its runtime checks come from the document, so TypeScript makes no static claims about a dynamically loaded document's output. Supply related documents through `externalSchemas`. Keys resolve against `baseUri`, and a document's `$id` establishes the base for its own references. Missing references raise `UnsupportedJsonSchemaError` without network requests.

```ts
import { fromJsonSchema } from "schemora";

const Contact = fromJsonSchema(
  { $ref: "contact", unevaluatedProperties: false },
  {
    baseUri: "https://example.org/schemas/app",
    externalSchemas: {
      contact: {
        type: "object",
        properties: { email: { type: "string", format: "email" } },
        required: ["email"],
      },
    },
    validateFormats: true,
  },
);

console.log(Contact.is({ email: '"Joe Bloggs"@mail' })); // true
console.log(Contact.decode({ email: "joe@mail", other: 1 }).ok); // false
console.log(Contact.encode({ email: "joe@mail" }).ok); // true
```

### Dynamic references and array evaluation

`$dynamicAnchor` registers a named target in its resource. For a [2020-12 dynamic reference](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.3.2) such as `{"$dynamicRef":"#node"}`, the local target must be a dynamic anchor before an outer resource can override it. A plain `$anchor` or JSON Pointer keeps its static target. When no draft is declared, the importer also accepts a bare name such as `{"$dynamicRef":"node"}` and gives a matching dynamic binding priority. Set `$schema` to `https://json-schema.org/draft/2020-12/schema` for URI-only resolution.

For [2019-09 recursive references](https://json-schema.org/draft/2019-09/json-schema-core#section-8.2.4.2), use `$recursiveAnchor: true` on the resource and `$recursiveRef: "#"` at a child value. An ordinary `$ref` remains static in either form. These bindings are scoped to the evaluation path and compiled into the shared schema graph.

`unevaluatedItems` checks the remaining elements after successful branches have contributed evaluated positions. By default, matching `contains` indices count as evaluated. A resource declaring draft 2019-09 uses its [earlier array rules](https://json-schema.org/draft/2019-09/json-schema-core#section-9.3.1.3). For example, the following schema accepts `[0, "ok", 1]` and rejects `[0, "ok", false]`.

```ts
import { fromJsonSchema } from "schemora";

const Entries = fromJsonSchema({
  type: "array",
  prefixItems: [{ type: "integer" }],
  contains: { type: "string" },
  unevaluatedItems: { type: "integer" },
});
console.log(Entries.is([0, "ok", 1]), Entries.is([0, "ok", false])); // true false
```

The [vendored test selection](./test/conformance/json-schema-official.test.ts) runs 953 core cases, 393 reference and evaluation cases across drafts, and 366 format assertions including 71 email cases. Tests compare the interpreter with generated modules on validation, decoding, encoding and checked serialization. These counts cover the selected files and keywords. Importing a schema does not guarantee a lossless `toJsonSchema` round trip.

## Package entry points

| Import | Purpose |
| --- | --- |
| `schemora` | Schemas, codecs, inference, results, errors, JSON Schema and Standard Schema |
| `schemora/async` | Asynchronous validation and conversion |
| `schemora/errors` | Structured error formatting and custom formatters |
| `schemora/json-schema` | Import and project JSON Schema |
| `schemora/standard` | Framework adapters |
| `schemora/audit` | `auditSchema` and `diffSchemas` |
| `schemora/ref` | Explicit interpreter operations with a recursion budget |
| `schemora/compiler` | Build-time analysis and module generation |
| `schemora/bun-plugin`, `schemora/unplugin` | Build plugins |

`schemora/runtime` and `schemora/internal/schema` supply generated code. Application code should import `s` from `schemora`.

`diffSchemas` compares accepted wire inputs with enumerable object fields. Relaxing a check before an unchanged conversion preserves previous results when the same branch still wins. For example, reducing the minimum length before `.trim()` is safe for a unique array. With `.catch("fallback")` after the trim, a previously rejected string can replace its fallback and duplicate another entry. The report marks that risk as `projection_changed`. The comparison does not call user predicates or converters to guess their behavior. See the [compatibility examples and limits](./INVARIANTS.md#graph-sharing-diagnostics-and-compatibility).

## Resource limits

The default recursion limit is 128 lazy transitions. The explicit interpreter and compiler accept a positive safe integer `maxDepth`. Both apply a second structural limit. The effective limit is the smaller of the requested value and `floor(384 / longestSegment)`. A segment counts schema nodes from the root or a recursive definition to the next lazy reference or leaf, excluding the reference itself. This guards cold JS stacks for definitions with several nested containers per transition. A schema segment longer than 384 is rejected. Recursive inputs beyond the limit produce `false` from `is`, a located `too_big` issue from checked conversions and a `RangeError` from trusted serialization. Custom callbacks still own their own resource use.

## Verification

Build the package before testing consumers. To install a local build in a second project, run `bun pm pack` and install the resulting tarball in that project.

```sh
bun install --frozen-lockfile
bun run build
bun run gen:fixtures
bun run check
bun run check:aot
bun test
bun run test:aot
bun run lint
bun run fmt:check
bun run test:integration
bun run test:rebuild
bun run test:soak
```

[Invariants and counterexamples](./INVARIANTS.md) records the conditions behind the optimizations and the limits of the tests. The [consumer fixture](./test/fixtures/consumer.mts) exercises strict TypeScript inference. Run `bun run bench 5` for five alternating Bun and Node rounds or `bun run bench:experience` to measure the single-order browser bundles. See [business workloads and measurement scope](./bench/README.md) for the inputs, assertions and interpretation.

`s.email()` checks ASCII address syntax including quoted local parts, single-label hosts and bracketed IPv4 or IPv6 addresses. It retains the 254-character mailbox limit. `s.templateLiteral` evaluates each part with its own flags, captures, format checks, text constraints and numeric bounds. A JSON Schema projection can lose part-local backreferences or format-specific checks.

## Migrating from Zod / Valibot

| Concept | Zod | Valibot | Schemora |
| --- | --- | --- | --- |
| Safe parse (no throw) | `schema.safeParse(x)` | `v.safeParse(schema, x)` | `schema.decode(x)` (`result.ok` / `result.value` / `result.issues`) |
| Throwing parse | `schema.parse(x)` | `v.parse(schema, x)` | `schema.parse(x)` (throws `ValidationError`) |
| Domain type guard | — | `v.is(schema, x)` | `schema.is(x)` |
| Bidirectional conversion | `.codec(...)` / `.transform(...)` | `v.transform(...)` | `s.codec.*` / `s.codec({ wire, domain, decode, encode })` |
| Checked one-way transform | `.transform(fn)` | `v.pipe(..., v.transform(fn))` | `.transform(outputSchema, fn)` |
| String bounds & trim | `z.string().min(1).trim()` | `v.pipe(v.string(), v.minLength(1), v.trim())` | `s.string({ min: 1 }).trim()` |
| Strict / passthrough object | `z.strictObject(...)` | `v.strictObject(...)` | `s.object(...).strict()` / `.passthrough()` |
| Missing vs explicit `undefined` | `.optional()` accepts both | `v.optional(...)` accepts both | `.optional()` = missing key; `.undefinable()` = explicit `undefined` |
| Safe integer (money/counts) | `z.int()` | `v.pipe(v.number(), v.safeInteger())` | `s.safeInt({ min: 0 })` |
| Inferred input / output types | `z.input<T>` / `z.output<T>` | `v.InferInput<T>` / `v.InferOutput<T>` | `InferIn<T>` / `InferOut<T>` |

## Examples & community

- **Runnable examples**: [examples/README.md](./examples/README.md) (basic validation, codecs & events, async & audit, CLI AOT, bundler AOT, Bun backend AOT)
- **Benchmarks & stability**: [bench/RESULTS.md](./bench/RESULTS.md) and [bench/STABILITY.md](./bench/STABILITY.md)
- **Correctness invariants**: [INVARIANTS.md](./INVARIANTS.md)
- **Contributing**: [CONTRIBUTING.md](./CONTRIBUTING.md)
- **Changelog**: [CHANGELOG.md](./CHANGELOG.md)
- **Security policy**: [SECURITY.md](./SECURITY.md)
- **License**: [MIT](./LICENSE)
