// Fresh processes matter here because stack use can change after JIT warm-up.
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deepStrictEqual, ok, throws } from "node:assert";
import { s, type AnySchema, type Schema, type Result } from "schemora";
import { refDecode } from "schemora/ref";
import { emitSchemasModule } from "schemora/compiler";

type Run = (x: unknown) => Result<unknown>;
type Module = {
  mode: string;
  decodeTree: Run;
  encodeTree: Run;
  isTree: (x: unknown) => boolean;
  validateStringifyTree: Run;
  stringifyTree: (x: unknown) => string;
};
const dir = await mkdtemp(join(tmpdir(), "schemora-depth-"));
const runtimeImport = import.meta.resolve("schemora/runtime");
const emit = (Tree: AnySchema, maxDepth?: number) =>
  emitSchemasModule(
    { Tree },
    {
      runtimeImport,
      schemaModuleImport: "./unused",
      targetEngine: typeof Bun === "undefined" ? "v8" : "bun",
      ts: false,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
    },
  );
try {
  for (const shape of ["array", "object"]) {
    for (const width of [6, 1, 2, 12]) {
      const array = shape === "array";
      const Tree = s.recursive<unknown>((self) => {
        let node = self;
        for (let i = 0; i < width; i++)
          node = (array ? s.array(node) : s.object({ x: node.optional() })) as Schema<unknown>;
        return node;
      }, "Tree");
      const file = join(dir, shape + width + ".mjs");
      const code = emit(Tree);
      ok(code.length < 120000, "duplicated nested serializer");
      await writeFile(file, code);
      const generated = (await import(pathToFileURL(file).href)) as Module;
      deepStrictEqual(generated.mode, "aot");
      const budget = Math.min(128, Math.floor(384 / width));
      const wrap = (v: unknown) => (array ? [v] : { x: v });
      for (const links of new Set([128, budget, 1, budget + 1, Math.ceil(50000 / width), -1])) {
        let input: unknown = array ? [] : {};
        if (links === -1) {
          const cycle: unknown[] & { x?: unknown } = [];
          if (array) {
            cycle.push(cycle);
            input = cycle;
          } else {
            const o: { x?: unknown } = {};
            o.x = o;
            input = o;
          }
        } else for (let i = 0; i < (links - 1) * width; i++) input = wrap(input);
        const valid = links > 0 && links <= budget;
        for (const guard of [Tree.is, generated.isTree]) deepStrictEqual(guard(input), valid);
        for (const run of [
          Tree.decode,
          Tree.encode,
          Tree.validateStringify,
          generated.decodeTree,
          generated.encodeTree,
          generated.validateStringifyTree,
        ]) {
          const r = run(input);
          deepStrictEqual(r.ok, valid);
          if (!r.ok) {
            deepStrictEqual(r.issues.length, 1);
            const issue = r.issues[0]!;
            deepStrictEqual(issue.code, "too_big");
            deepStrictEqual(
              issue.path,
              new Array<string | number>(budget * width).fill(array ? 0 : "x"),
            );
          } else if (typeof r.value === "string") deepStrictEqual(r.value, JSON.stringify(input));
          else deepStrictEqual(JSON.stringify(r.value), JSON.stringify(input));
        }
        if (!valid)
          for (const stringify of [Tree.stringify, generated.stringifyTree])
            throws(() => stringify(input), /Max stringify depth/);
      }
      for (const bad of [NaN, 0, -1, Infinity, 0.5]) {
        throws(() => emit(Tree, bad), /maxDepth/);
        throws(() => refDecode(Tree, null, { maxDepth: bad }), /maxDepth/);
      }
    }
  }
  // A previously visited suffix must still count towards the longest path.
  for (const shared of [1, 190, 370]) {
    let suffix: Schema<unknown> = s.int() as Schema<unknown>;
    for (let i = 1; i < shared; i++) suffix = s.array(suffix) as Schema<unknown>;
    for (const length of [384, 385]) {
      let prefix = suffix;
      for (let i = shared + 1; i < length; i++) prefix = s.array(prefix) as Schema<unknown>;
      for (const fields of [
        { prefix, suffix },
        { suffix, prefix },
      ]) {
        const graph = s.object(fields);
        if (length === 384) deepStrictEqual(graph.is({}), false);
        else {
          throws(() => graph.decode({}), /structural depth/);
          throws(() => emit(graph), /structural depth/);
        }
      }
    }
  }
  const Choice = s.union([s.array(s.int()), s.string()]);
  const file = join(dir, "large.mjs");
  await writeFile(file, emit(Choice));
  const big = (await import(pathToFileURL(file).href)) as Module;
  for (const n of [1, 150000]) {
    const data = Array.from({ length: n }, () => false);
    for (const run of [Choice.decode, big.decodeTree]) {
      const r = run(data);
      ok(!r.ok);
      deepStrictEqual(r.issues.length, n);
      deepStrictEqual(r.issues.at(-1)?.path, [n - 1]);
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
