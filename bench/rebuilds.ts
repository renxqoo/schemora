import { mkdtemp, rm, writeFile, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, match, deepStrictEqual } from "node:assert";
import { setImmediate as tick } from "node:timers/promises";
import { schemoraRollupPlugin } from "schemora/unplugin";

const dir = await mkdtemp(join(tmpdir(), "schemora-rebuild-"));
const rounds = Number(process.env.BUILD_ROUNDS ?? 80);
ok(Number.isInteger(rounds) && rounds >= 4);
const gc = typeof Bun === "undefined" ? globalThis.gc : () => Bun.gc(true);
if (!gc) throw Error("Use node --expose-gc");
try {
  await mkdir(join(dir, "node_modules"));
  await symlink(process.cwd(), join(dir, "node_modules/schemora"), "dir");
  const leaf = join(dir, "schema.mjs"),
    app = join(dir, "main.mjs");
  const plugin = schemoraRollupPlugin({ strictAot: true });
  const id = plugin.resolveId("./schema.mjs?aot", app)!;
  const files = new Set<string>();
  const ctx = { addWatchFile: (f: string) => files.add(f) };
  const source =
    'import {s} from "schemora";\nimport {Item} from "./schema.mjs";\nexport const Api=s.compile(Item);';
  const samples: number[] = [];
  for (let i = 0; i < rounds; i++) {
    // Every fresh graph owns a large allocation. Caching a graph per rebuild
    // would retain at least 0.75 MiB per iteration in Node.
    await writeFile(
      leaf,
      `import {s} from "schemora";
  export const data=new Array(100000).fill(1);
  export const Item=s.literal("revision-${i}");`,
    );
    const code =
      i % 2 === 0
        ? await plugin.load.call(ctx, id)
        : (await plugin.transform!.call(ctx, source, app))?.code;
    ok(code && files.has(leaf), "missing code or watched dependency");
    ok(code.includes('"revision-' + i + '"'), "stale compiled value");
    if (i % 4 === 3) {
      await tick();
      gc();
      await tick();
      gc();
      const { heapUsed, rss } = process.memoryUsage();
      console.log(JSON.stringify({ round: i + 1, heapUsed, rss }));
      samples.push(heapUsed);
    }
  }
  const growth = samples.at(-1)! - samples[0]!;
  console.log(JSON.stringify({ rounds, growth }));
  ok(growth < 10 * 1024 ** 2, "rebuilding a schema retained more than 10 MiB");
  const diagnostics: string[] = [];
  const strict = schemoraRollupPlugin({
    strictAot: true,
    onDiagnostic: (d) => diagnostics.push(d.level),
  });
  await strict
    .transform!.call(ctx, source.replace("compile(Item)", "compile(unknownSchema)"), app)
    .then(
      () => {
        throw Error("strict fallback");
      },
      (e) => match(String(e), /strictAot/),
    );
  deepStrictEqual(diagnostics, ["error"]);
} finally {
  await rm(dir, { recursive: true, force: true });
}
