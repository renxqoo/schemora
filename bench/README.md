# Business benchmarks

See the [measured results and integration notes in Chinese](./RESULTS.md) for five rounds on Bun and Node, HTTP timings and browser bundle sizes.

From the project root, use the locked dependencies and build the two generated targets first. The full run requires both Bun and Node on PATH.

```sh
bun install --frozen-lockfile
bun run build
bun run gen:fixtures
bun run bench 5
bun run bench:experience
```

`bun run bench 5` runs five fresh processes per runtime per test type. It alternates which runtime goes first, rotates the order of the adapters, prints medians and ranges, and reports the directory containing raw JSONL measurements. Benchmarks run sequentially. For a single pass run `bun bench/compiled-bench.ts` or `node bench/compiled-bench.ts`. Set `BENCH_VERIFY=1` to run just the correctness checks.

## What is measured

Fixtures are deterministic business examples. They contain no production data. Before timing, the suite compares each adapter's complete output with the oracle for every input and checks that the sample pool is unchanged. Tinybench warms each adapter for 75 ms and measures for at least 150 ms. Each iteration processes 64 inputs, except the single 1,000-order export. Reported ns/op divide mean batch latency by operations per batch. Each adapter consumes a checksum to keep the results observable.

| Suite                                               | Contract                                                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `order.guard`                                       | Test only the domain predicate on 64 orders, half with a note. Only libraries with a predicate participate.                                                              |
| `order.decode`, `order.reject`                      | Strip an internal memo and return a projected order or reject one malformed field. Invalid cases rotate through four fields.                                             |
| `checkout.guard`                                    | Check a user, address and ten line items.                                                                                                                                |
| `checkout.decode`, `checkout.reject`                | Drop unknown fields on the order, user and every line item, or reject a bad quantity in the final line.                                                                  |
| `checkout.http`                                     | In-memory JSON parse, validate and project, compute the receipt, then encode the JSON response as UTF-8. Four of 64 inputs are rejected.                                 |
| `events.*`                                          | Dispatch over 20 event types. Decode removes a trace field. Encoding starts with a valid typed event.                                                                    |
| `query.*`                                           | Decode strict decimal page parameters with a default page size, reverse the conversion, or serialize checked domain values.                                              |
| `response.order`, `response.mixed`, `response.bulk` | Serialize trusted values and consume actual UTF-8 bytes. Mixed notes include quotes, newlines and non-ASCII text. Bulk measures one array of 1,000 orders per operation. |
| `response.checked`                                  | Validate and serialize the mixed pool using Schemora's checked API.                                                                                                      |

`bench/http.ts` adds a real HTTP server bound to a random loopback port. It sends 4,096 warmup requests and 32,768 measured requests per adapter with eight concurrent clients. Every status code and response body is checked. The server, client and checks run in the same process, so results include scheduling, client allocation and networking. Each runtime uses its own fetch implementation. Tail percentiles are per round. The experiment does not model databases, TLS, external services or long-running production traffic.

`bench/experience.ts` builds a separate browser ESM bundle for each order decoder, including projection and the success/failure mapping. It checks the bundled output before recording minified and gzip byte counts. Seven fresh processes per runtime measure dynamic import of that local bundle plus the first decode. Process startup and schema generation are excluded. Additional probes cover prototype inheritance, exact optionality and unsafe integers. Policy differences must be interpreted against the application's contract.

## How to compare

Ref uses the public schema methods. AOT uses the generated Bun or V8 target. All validators are prepared outside timed operations. A rejected result consumes its success flag. Formatting error messages is excluded. TypeBox participates in guard tests. Native JSON and fast-json-stringify participate in trusted serialization. Different libraries have different defaults for properties and integers even when all benchmark samples agree. Keep operations separate and compare on the same runtime. The diagnostic microbenchmarks in `idioms.ts` and `probe-deep.ts` are separate from the business suite.

## Stability and framework checks

See the [latest reliability report](./STABILITY.md) for the measured results. Run these commands after building the package and generating the fixtures.

```sh
bun run test:integration
bun run test:rebuild
bun run test:soak
SOAK_SECONDS=180 SOAK_CLIENTS=48 bun run test:soak
```

- `test:integration` installs the local tarball into a temporary consumer with a separate dependency lock. Node builds browser ESM through esbuild and Vite. Both Node and Bun check the mode, converted values and nested field errors of the direct and generated versions with the React Hook Form Standard Schema resolver and Hono.
- `test:rebuild` alternates a virtual module and an in-file transformation over 80 revisions per runtime. Each dependency allocates 100,000 entries. The script checks current values, watched files, strict diagnostics and retained heap growth below 10 MiB between samples at revisions 4 and 80. Set `BUILD_ROUNDS` for longer sessions.
- `test:soak` runs Bun and Node sequentially for 300 seconds each with 24 concurrent clients per runtime. It checks every success, synchronous field error and asynchronous rejection. Each response has an independent expected status and body. Every ten seconds it drains requests, creates 256 temporary schemas, explicitly collects garbage twice and prints a JSON memory sample. It compares the last quarter of samples with the same number after skipping the first warm-up sample. The upper median is used for even sample counts. Growth of 16 MiB of used heap or 128 MiB of RSS fails the run. Longer runs can use `SOAK_SECONDS=3600`. To overlap the runtimes launch `bun bench/stability.ts` and `node --expose-gc bench/stability.ts` concurrently. These runs check consistency and retained memory. They do not measure isolated throughput or instantaneous peaks.
