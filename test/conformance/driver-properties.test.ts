import { loadFreshSchemaModule } from "../../src/driver/module-loader.ts";
import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import { extractPatternBindingNames, extractTopLevelDecls } from "../../src/driver/decl-scan.ts";
import { sanitizeExecArgv } from "../../src/driver/job.ts";
import { hasCandidateCompileCall } from "../../src/driver/source-scan.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { loadTsConfigPathsSync, stripJsonComments } from "../../src/driver/tsconfig-paths.ts";
import {
  schemoraEsbuildPlugin,
  schemoraRollupPlugin,
  schemoraVitePlugin,
} from "../../src/driver/unplugin.ts";
import { s, type StandardJsonSchemaV1, type CompileMethod } from "../../src/index.ts";

const opts = {
  coreImport: path.resolve("src/index.ts"),
  runtimeImport: path.resolve("src/runtime/index.ts"),
  strictAot: true,
};
const imports = `import {s} from ${JSON.stringify(opts.coreImport)};\n`;

async function withModule(
  src: string,
  verify: (mod: Record<string, unknown>) => void,
  strictAot = true,
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-compile-"));
  try {
    const file = path.join(dir, "app.ts");
    const result = await transformInFileCompile(imports + src, file, { ...opts, strictAot });
    if (strictAot) expect(result).not.toBeNull();
    await fs.writeFile(file, result?.code ?? imports + src);
    verify((await import(file)) as Record<string, unknown>);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("I14 / 20: dependent declarations retain source order across alias depths", async () => {
  for (const n of [1, 2, 5]) {
    const defs = Array.from({ length: n }, (_, i) => `const T${i + 1}=T${i}.readonly()`);
    await withModule(
      `const T0=s.int()
${defs.join("\n")}
export const Order=s.compile(s.object({qty:T${n}}))`,
      (mod) => {
        const check = (mod.Order as { is: (v: unknown) => boolean }).is;
        expect(check({ qty: 1 })).toBe(true);
        expect(check({ qty: "1" })).toBe(false);
      },
    );
  }
});

test("I14: compile method selection and encodability agree with the built contract", async () => {
  const all: CompileMethod[] = [
    "is",
    "decode",
    "encode",
    "parse",
    "validateStringify",
    "stringify",
  ];
  const subsets = Array.from({ length: 1 << all.length }, (_, mask) =>
    all.filter((_, i) => (mask & (1 << i)) !== 0),
  );
  const source = subsets
    .map(
      (methods, i) => `const M${i}=${JSON.stringify(methods)};
export const C${i}=s.compile(s.string(),{methods:M${i}});`,
    )
    .join("\n");
  await withModule(
    source +
      `
export const One=s.compile(s.string().trim());
export const Std=s.compile(s.object({x:s.string().trim()}),{jsonSchema:true});`,
    (mod) => {
      for (const [i, methods] of subsets.entries()) {
        const keys: string[] = ["mode", ...methods];
        if (methods.includes("parse") && !methods.includes("decode")) keys.push("decode");
        if (keys.includes("decode")) keys.push("~standard");
        expect(Object.keys(s.compile(s.string(), { methods })).sort()).toEqual(keys.sort());
        expect(Object.keys(mod["C" + i] as object).sort()).toEqual(keys);
      }
      expect(s.compile(s.string().trim()).encode).toBeUndefined();
      expect(
        s.compile(s.object({ x: s.string().trim() }), { jsonSchema: true }).encode,
      ).toBeUndefined();
      for (const field of [mod.One, mod.Std])
        expect((field as { encode: unknown }).encode).toBeUndefined();
    },
  );
});

test("I14 / 3: Standard Schema metadata treats every property name as data", async () => {
  const names = ["__proto__", "constructor", "toString", "", "a/b"];
  await withModule(
    `export const Std=s.compile(s.object({${names.map((k) => `[${JSON.stringify(k)}]:s.int()`).join(",")}}),{jsonSchema:true});`,
    (mod) => {
      const std = (mod.Std as StandardJsonSchemaV1)["~standard"].jsonSchema;
      for (const side of ["input", "output"] as const)
        for (const target of ["llm-strict", "draft-2020-12"]) {
          const schema = std[side]({ target });
          expect(Object.keys(schema.properties as object)).toEqual(names);
          expect(schema.required).toEqual(names);
        }
    },
  );
});

test("I14: granular serializers include recursively referenced intersection encoders", async () => {
  await withModule(
    `const Tree=s.recursive(self=>s.intersection(s.object({k:s.codec.intString()}),s.object({next:self.optional()})),"tree");
export const str=s.compile(Tree,{methods:["stringify"]}).stringify;
export const checked=s.compile(Tree,{methods:["validateStringify"]}).validateStringify;`,
    (mod) => {
      for (const k of [0, 1, 42]) {
        const value = { k, next: { k: k + 1 } };
        const json = JSON.stringify({ k: String(k), next: { k: String(k + 1) } });
        expect((mod.str as (v: unknown) => string)(value)).toBe(json);
        expect((mod.checked as (v: unknown) => unknown)(value)).toEqual({ ok: true, value: json });
      }
    },
  );
});

test("I14: different factory invocations and unrelated local functions cannot share compiled dependencies", async () => {
  await withModule(
    `const T=s.string();
export function make(min:number){return s.compile(s.number().refine(x=>x>min))}
export function shadow(T){return s.compile(T)}
export const arrow=(min:number)=>s.compile(s.number().refine(x=>x>min))`,
    (mod) => {
      for (const key of ["make", "arrow"]) {
        const limits = [1, 5, 9];
        const guards = limits.map((n) =>
          (mod[key] as (min: number) => { is: (v: number) => boolean })(n),
        );
        for (const [i, guard] of guards.entries())
          for (const n of limits) expect(guard.is(n)).toBe(n > limits[i]!);
      }
      expect((mod.shadow as (t: unknown) => { is: (v: number) => boolean })(s.int()).is(1)).toBe(
        true,
      );
    },
    false,
  );
  expect(
    await transformInFileCompile(
      "const compileSchema=(x)=>x; export const y=compileSchema(42);",
      path.resolve("app.ts"),
      opts,
    ),
  ).toBeNull();
});

test("I14: rebuilding a transitive import actually changes both virtual and in-file validators", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-reload-"));
  try {
    const plugin = schemoraVitePlugin(opts);
    const app = path.join(dir, "app.ts"),
      mid = path.join(dir, "mid.ts"),
      leaf = path.join(dir, "leaf.ts");
    const id = plugin.resolveId("./mid.ts?aot", app)!;
    await fs.writeFile(mid, 'export {Item} from "./leaf.ts";');
    const src =
      imports + 'import {Item} from "./mid.ts";\nexport const ItemContract=s.compile(Item);';
    const watched = new Set<string>();
    const ctx = { addWatchFile: (f: string) => watched.add(f) };
    for (const n of [1, 2, 3]) {
      await fs.writeFile(leaf, imports + `export const Item=s.literal(${n});`);
      const virtual = await plugin.load.call(ctx, id);
      const built = await plugin.transform!.call(ctx, src, app);
      const v = path.join(dir, `virtual${n}.js`),
        f = path.join(dir, `app${n}.ts`);
      await fs.writeFile(v, virtual!);
      await fs.writeFile(f, built!.code);
      const a = ((await import(v)) as { isItem: (x: number) => boolean }).isItem;
      const b = ((await import(f)) as { ItemContract: { is: (x: number) => boolean } }).ItemContract
        .is;
      for (const x of [1, 2, 3]) {
        expect(a(x)).toBe(x === n);
        expect(b(x)).toBe(x === n);
      }
    }
    expect(watched.has(leaf)).toBe(true);
    const affected = () =>
      plugin.handleHotUpdate!({
        file: leaf,
        modules: [],
        server: { moduleGraph: { getModuleById: (id) => ({ id }) } },
      });
    expect(
      affected()
        ?.map((m) => m.id)
        .sort(),
    ).toEqual([app, id].sort());
    await plugin.transform!.call(ctx, "export const x=1", app);
    expect(affected()?.map((m) => m.id)).toEqual([id]);
    await fs.writeFile(mid, imports + "export const Item=s.int();");
    await plugin.load.call(ctx, id);
    expect(affected()).toBeUndefined();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("I6 / 10: CLI rejects partial, fractional and unsafe maximum depths before emitting code", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-cli-"));
  try {
    const input = path.join(dir, "model.ts");
    await fs.writeFile(input, imports + "export const Model=s.int();");
    for (const depth of ["0", "-1", "3oops", "1.5", "9007199254740992", "1", "12"]) {
      const output = path.join(dir, "generated" + depth + ".ts");
      const res = Bun.spawnSync(["bun", "dist/cli.js", input, output, "--max-depth=" + depth]);
      const valid = depth === "1" || depth === "12";
      expect(res.exitCode).toBe(valid ? 0 : 1);
      expect(await Bun.file(output).exists()).toBe(valid);
      if (!valid) expect(res.stderr.toString()).toContain("Invalid --max-depth");
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("fresh module graphs never run an imported schema's main block, even after a failed load", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-graph-"));
  try {
    const entry = path.join(dir, "schema.ts");
    for (const version of [1, 2, null, 3]) {
      await fs.writeFile(
        entry,
        version === null
          ? 'throw new Error("bad schema")'
          : `if(import.meta.main)throw new Error("ran main");
             export const {main}=import.meta;
             export const version=${version}; export default version*2;`,
      );
      if (version === null)
        await expect(loadFreshSchemaModule(entry)).rejects.toThrow("bad schema");
      else {
        const mod = await loadFreshSchemaModule(entry);
        expect(mod.main).toBe(false);
        expect(mod.version).toBe(version);
        expect(mod.default).toBe(version * 2);
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("AOT source check and a compiled consumer run without warnings or disk imports", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-standalone-"));
  try {
    await fs.mkdir(path.join(dir, "node_modules"));
    await fs.symlink(process.cwd(), path.join(dir, "node_modules/schemora"), "dir");
    const schema = path.join(dir, "packet.schema.ts");
    const main = path.join(dir, "main.ts");
    const exe = path.join(dir, "app");
    await fs.writeFile(
      schema,
      `import {s,fromJsonSchema} from "schemora";
    export const Mail=s.email();
    export const Label=s.templateLiteral(["x/",s.string({pattern:/a|ab/uy}),":",Mail]);
    export const Key=s.string({pattern:/a/my});
    export const Doc=fromJsonSchema({type:"object",properties:{id:{type:"integer"}},unevaluatedProperties:false});
    export const Tree=fromJsonSchema({
      $id:"https://example.org/strict",$dynamicAnchor:"node",$ref:"base",unevaluatedItems:false,
      $defs:{base:{$id:"base",$dynamicAnchor:"node",type:"array",prefixItems:[{$dynamicRef:"#node"}]}}
    });
  `,
    );
    await fs.writeFile(
      main,
      `import {isMail,isLabel,isKey,isDoc,isTree,decodeTree,encodeTree,validateStringifyTree} from "./packet.gen.ts";
    import { Tree } from "./packet.schema.ts";

    for(const [value,ok] of [[[],true],[[[[]]],true],[[[[],[]]],false],[[1],false]] as const){
      if(isTree(value)!==ok||decodeTree(value).ok!==ok||Tree.encode(value).ok!==ok||encodeTree(value).ok!==ok||validateStringifyTree(value).ok!==ok)throw Error("wrong dynamic binding");
    }
    for(const [value,ok] of [['"a @"@io',true],['a@[300.0.0.1]',false],['a@[IPv6:::1]',true]] as const){
      if(isMail(value)!==ok||isLabel("x/ab:"+value)!==ok||isLabel("x/a:"+value)!==ok)throw Error(value);
    }
    if(!isKey("a")||isKey("\\na")||!isDoc({id:1})||isDoc({extra:1}))throw Error("wrong predicate");
  `,
    );
    for (const cmd of [
      ["bun", "run", "check:aot"],
      ["bun", "dist/cli.js", schema, path.join(dir, "packet.gen.ts")],
      ["bun", "build", "--compile", "--aot", main, "--outfile=" + exe],
      [exe],
    ]) {
      const result = Bun.spawnSync(cmd);
      const log = result.stdout.toString() + result.stderr.toString();
      expect(result.exitCode, log).toBe(0);
      expect(log).not.toMatch(/\b(?:warning|warn)\b|TS1000\d+/i);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("CLI never writes over a source module or its filesystem aliases", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-cli-alias-"));
  try {
    const input = path.join(dir, "input.ts");
    const src = `import {s} from ${JSON.stringify(path.resolve("src/index.ts"))};export const Text=s.string();`;
    await fs.writeFile(input, src);
    const link = path.join(dir, "link.ts"),
      hard = path.join(dir, "hard.ts");
    await fs.symlink(input, link);
    await fs.link(input, hard);
    for (const output of [input, link, hard]) {
      const run = Bun.spawnSync(["bun", "dist/cli.js", input, output]);
      expect(await fs.readFile(input, "utf8")).toBe(src);
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain("same file");
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("compiled method selection handles whitespace and rejects unknown options", async () => {
  for (const spaces of [" ", "\n ", "\t"]) {
    await withModule(
      `export const Numeric=s${spaces}.${spaces}compile${spaces}(s.int(),{methods:["is"]});`,
      (mod) => {
        const api = mod.Numeric as { is: (value: unknown) => boolean };
        expect(Object.keys(api)).toEqual(["mode", "is"]);
        expect(api.is(8)).toBe(true);
        expect(api.is(8.25)).toBe(false);
      },
    );
  }
  for (const method of ["check", "constructor", "toString", "__proto__"]) {
    const methods = [method] as CompileMethod[];
    expect(() => s.compile(s.string(), { methods })).toThrow(/Unknown compile method/);
    await expect(
      withModule(
        `export const Bad=s.compile(s.string(),{methods:${JSON.stringify(methods)}});`,
        () => {},
      ),
    ).rejects.toThrow(/Unknown compile method/);
  }
});

test("standard adapters do not silently substitute a different JSON Schema target", async () => {
  const Ref = s.compile(s.int(), { jsonSchema: true });
  await withModule("export const Aot=s.compile(s.int(),{jsonSchema:true});", (mod) => {
    for (const api of [Ref, mod.Aot as typeof Ref]) {
      for (const side of ["input", "output"] as const) {
        const emit = api["~standard"].jsonSchema[side];
        for (const target of ["draft-07", "other", ""])
          expect(() => emit({ target })).toThrow(/Unsupported JSON Schema target/);
        for (const target of ["draft-2020-12", "llm-strict"] as const)
          expect(emit({ target })).toEqual(s.int().toJsonSchema({ target }));
      }
    }
  });
});

test("package types and standalone TypeScript emitters work in strict ESM consumers", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-consumer-"));
  try {
    await fs.mkdir(path.join(dir, "node_modules"));
    await fs.symlink(process.cwd(), path.join(dir, "node_modules/schemora"), "dir");
    const { emitSchemaModule } = await import("../../src/compiler/index.ts");
    const consumer = path.join(dir, "consumer.mts");
    await fs.copyFile("test/fixtures/consumer.mts", consumer);
    const files = [consumer];
    for (const [name, schema, wire, domain] of [
      ["Text", s.string(), "string", "string"],
      ["Numeric", s.codec.intString(), "string", "number"],
      ["DateTime", s.codec.isoDateTime(), "string", "Date"],
    ] as const) {
      for (const methods of [
        ["is"],
        ["parse"],
        ["encode"],
        ["validateStringify"],
        ["is", "decode", "parse", "encode", "stringify", "validateStringify"],
      ] as const) {
        const file = path.join(dir, name + "-" + methods.join("-") + ".mts");
        const { code } = emitSchemaModule(schema, {
          name,
          tsTypes: true,
          methods,
          outTypeExpr: domain,
          inTypeExpr: wire,
        });
        await fs.writeFile(file, code);
        files.push(file);
        const mod = (await import(file)) as Record<string, unknown>;
        const expected = new Set<string>(methods);
        if (expected.has("parse")) expected.add("decode");
        expect(Object.keys(mod).sort()).toEqual(
          [...expected]
            .map((m) => m + name)
            .concat("mode")
            .sort(),
        );
      }
    }
    const runs = [
      [
        path.resolve("node_modules/.bin/tsc"),
        "--ignoreConfig",
        "--strict",
        "--noEmit",
        "--module",
        "nodenext",
        "--target",
        "es2023",
        "--noUncheckedIndexedAccess",
        "--exactOptionalPropertyTypes",
        ...files,
      ],
      ["bun", consumer],
      ["node", consumer],
    ];
    for (const cmd of runs) {
      const run = Bun.spawnSync(cmd);
      expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(0);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("inline callbacks keep executable schema bindings after the AOT transform", async () => {
  const ref = s.string().transform(s.int(), (value) => s.coerce.int().parse(value));
  await withModule(
    `
    export const Numeric=s.compile(s.string().transform(s.int(), value=>s.coerce.int().parse(value)));
    export const Check=s.compile(s.int().refine(function(value){return s.int({min:2}).is(value)}));
    export const Tag=s.compile(s.string().transform(s.string(), ()=>s.boolean().toJsonSchema().type));
    export const Typed=s.compile(s.codec({
      name:"typed",wire:s.string(),domain:s.int(),
      decode(value) { return s.coerce.int().parse(value) },
      encode(value) { return s.string().parse(String(value)) }
    }));
  `,
    (mod) => {
      const numeric = mod.Numeric as typeof ref;
      const check = mod.Check as typeof ref;
      const tag = mod.Tag as { decode: (v: string) => unknown };
      const typed = mod.Typed as typeof ref;
      for (const n of [-8, 0, 1, 2, 11]) {
        expect(numeric.decode(String(n))).toEqual(ref.decode(String(n)));
        expect(check.is(n)).toBe(n >= 2);
        expect(tag.decode(String(n))).toEqual({ ok: true, value: "boolean" });
        expect(typed.decode(String(n))).toEqual(ref.decode(String(n)));
      }
    },
  );
});

test("installed command generates runnable ESM without requiring Bun in a Node project", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-node-cli-"));
  try {
    const bin = path.join(dir, "node_modules", ".bin");
    const nodeBin = Bun.which("node")!;
    const isWin = process.platform === "win32";
    await fs.mkdir(bin, { recursive: true });
    await fs.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");
    if (!isWin) {
      await fs.symlink(path.resolve("dist/cli.js"), path.join(bin, "schemora"));
      await fs.symlink(nodeBin, path.join(bin, "node"));
    }
    const run = (args: string[]) =>
      Bun.spawnSync(args, {
        cwd: dir,
        env: { ...process.env, PATH: isWin ? path.dirname(nodeBin) : bin },
      });
    for (const ext of ["mts", "mjs"]) {
      const input = "order.schema." + ext;
      const output = "order.generated." + ext;
      await fs.writeFile(
        path.join(dir, input),
        'import {s} from "schemora";export const Order=s.object({n:s.int().refine(x=>x>0)});',
      );
      const gen = run(
        isWin
          ? [nodeBin, path.resolve("dist/cli.js"), input, output, "--v8"]
          : [path.join(bin, "schemora"), input, output, "--v8"],
      );
      expect(gen.exitCode, gen.stderr.toString()).toBe(0);
      const exec = run([
        isWin ? nodeBin : path.join(bin, "node"),
        "--input-type=module",
        "-e",
        `import {isOrder} from "./${output}";for(let i=-4;i<5;i++)if(isOrder({n:i})!==(i>0))throw Error("invalid result")`,
      ]);
      expect(exec.exitCode, exec.stderr.toString()).toBe(0);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("execution mode is visible even with no methods and strictAot prevents runtime fallback", async () => {
  for (const methods of [[], ["is"], ["decode"], ["parse", "encode"]] as const) {
    expect(s.int().mode).toBe("ref");
    expect(s.compile(s.int(), { methods }).mode).toBe("ref");
    expect(() => s.compile(s.int(), { methods, strictAot: true })).toThrow(/AOT/);
    await withModule(
      `export const Plan=s.compile(s.int(),{methods:${JSON.stringify(methods)},strictAot:true})`,
      (m) => {
        expect((m.Plan as { mode: string }).mode).toBe("aot");
      },
    );
  }
  expect(() => s.compile(s.string(), { strictAot: true, jsonSchema: true })).toThrow(/AOT/);
  expect(s.compile(s.string(), { jsonSchema: true }).mode).toBe("ref");
  await withModule(
    "export const Std=s.compile(s.string(),{strictAot:true,jsonSchema:true});",
    (m) => expect((m.Std as { mode: string }).mode).toBe("aot"),
  );
});
test("JSON projection always supplies a decoder, even without explicit methods", async () => {
  for (const methods of [[], ["is"], ["parse"]] as const) {
    const direct = s.compile(s.int(), { methods, jsonSchema: true });
    await withModule(
      `export const Std=s.compile(s.int(),{strictAot:true,jsonSchema:true,methods:${JSON.stringify(methods)}});`,
      (m) => {
        const compiled = m.Std as typeof direct;
        expect(Object.keys(compiled).sort()).toEqual(Object.keys(direct).sort());
        for (const value of [null, 0, 2.5, "1"]) {
          expect(compiled.decode(value)).toEqual(direct.decode(value));
          expect(compiled["~standard"].validate(value)).toEqual(
            direct["~standard"].validate(value),
          );
        }
      },
    );
  }
});
test("partial evaluation never changes a mutable bound", async () => {
  for (const kind of ["let", "var"]) {
    const source = `${kind} min=1;
min=3;
export const P=s.compile(s.int({min}));`;
    await withModule(
      source,
      (m) => {
        const p = m.P as { is: (x: number) => boolean; mode: string };
        for (const n of [0, 1, 2, 3]) expect(p.is(n)).toBe(n >= 3);
        expect(p.mode).toBe("ref");
      },
      false,
    );
    await expect(
      transformInFileCompile(imports + source, path.resolve("app.ts"), {
        ...opts,
        onDiagnostic: () => {},
      }),
    ).rejects.toThrow(/strictAot/);
  }
});
test("compact imports, late imports, type arguments and user bindings produce executable AOT", async () => {
  const core = JSON.stringify(opts.coreImport);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-sites-"));
  try {
    for (const [i, clause] of [
      `import{s}from${core};`,
      `import {readFile} from "node:fs"; import {s} from ${core};`,
      `import {s} from ${core};`,
    ].entries()) {
      const file = path.join(dir, i + ".ts");
      const call = ["(T)", " /* AOT */ (T)", "<typeof T>(T)"][i];
      const source =
        clause +
        `
 const _FAIL=3, _makeStandard=1;
 const T=s.codec.intString();
 export const P=s.compile${call};
 export const answer=P.parse("5")+_FAIL+_makeStandard;
 import {formatIssues} from ${core};`;
      const transformed = await transformInFileCompile(source, file, opts);
      expect(transformed?.compiledCount).toBe(1);
      await fs.writeFile(file, transformed!.code);
      const actual = (await import(file)) as { answer: number; P: { mode: string } };
      expect(actual.answer).toBe(9);
      expect(actual.P.mode).toBe("aot");
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test("anonymous refinements do not expose unrelated declaration order", async () => {
  for (const n of [0, 2, 8]) {
    const source =
      Array.from({ length: n }, (_, i) => `const other${i}=s.int().refine(x=>x>0);`).join("\n") +
      `
 export const Rule=s.compile(s.int().refine(x=>x>0));`;
    await withModule(source, (m) => {
      const r = (m.Rule as { decode: (x: number) => unknown }).decode(-1);
      expect(r).toEqual({ ok: false, issues: [{ code: "custom", path: [] }] });
      expect<unknown>(
        s
          .int()
          .refine((x) => x > 0)
          .decode(-1),
      ).toEqual(r);
    });
  }
});

test("static rewriting respects actual imports, side-effect directives and subsequent option edits", async () => {
  for (const text of [`import {s} from 'schemora';`, `import{s}from'schemora'`]) {
    await withModule(
      `export const prose=${JSON.stringify(text)};
export const Check=s.compile(s.int());`,
      (m) => {
        expect(m.prose).toBe(text);
        expect((m.Check as { mode: string }).mode).toBe("aot");
      },
    );
  }
  for (const edit of ["opts.min=4", 'opts["min"]=4', "opts.min+=3"]) {
    await withModule(
      `const opts={min:1};
${edit};
export const P=s.compile(s.int(opts));`,
      (m) => {
        const p = m.P as { is: (n: number) => boolean; mode: string };
        expect(p.is(3)).toBe(false);
        expect(p.is(4)).toBe(true);
        expect(p.mode).toBe("ref");
      },
      false,
    );
  }
});

test("I35: exact aliases and longest prefixes select the same file regardless of declaration order", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-paths-"));
  try {
    const cfg = path.join(dir, "tsconfig.json");
    const rules: [string, string[]][] = [
      ["config", ["./one.ts"]],
      ["config2", ["./two.ts"]],
      ["cfg/*", ["./one.ts"]],
      ["cfg/sub/*", ["./*.ts"]],
      ["cfg/sub/exact", ["./two.ts"]],
    ];
    for (const [file, min] of [
      ["one", 1],
      ["two", 2],
      ["exact", 3],
    ] as const)
      await fs.writeFile(path.join(dir, file + ".ts"), "export const min=" + min + ";");
    let i = 0;
    for (const entries of [rules, [...rules].reverse()]) {
      await fs.writeFile(
        cfg,
        JSON.stringify({ compilerOptions: { paths: Object.fromEntries(entries) } }),
      );
      for (const spec of ["config2", "cfg/sub/two", "cfg/sub/exact"]) {
        const file = path.join(dir, "app" + i++ + ".ts");
        const source =
          imports + 'import {min} from "' + spec + '";\nexport const Plan=s.compile(s.int({min}));';
        const result = await transformInFileCompile(source, file, opts);
        if (!result) throw Error("missing transform");
        await fs.writeFile(file, result.code);
        const { Plan } = (await import(file)) as { Plan: { is(v: number): boolean } };
        for (const n of [0, 1, 2, 3]) expect(Plan.is(n), spec).toBe(n >= 2);
        expect(result.watchedFiles).toContain(path.join(dir, "two.ts"));
        expect(result.watchedFiles).toContain(cfg);
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("I14: caller bindings cannot shadow intrinsics in emitted methods", async () => {
  for (const name of ["Number", "Object", "Array", "Symbol", "JSON", "globalThis"]) {
    await withModule(
      "const " + name + "=42;\nexport const Plan=s.compile(s.object({n:s.int(),x:s.string()}));",
      (mod) => {
        const plan = mod.Plan as {
          is(x: unknown): boolean;
          validateStringify(x: unknown): unknown;
        };
        for (const n of [1, "1", 0.5]) {
          const value = { n, x: '"' };
          expect(plan.is(value)).toBe(n === 1);
          if (n === 1)
            expect(plan.validateStringify(value)).toEqual({
              ok: true,
              value: JSON.stringify(value),
            });
        }
      },
    );
  }
});

test("dist/cli.js can be imported programmatically in Node without executing CLI entrypoint", () => {
  const nodeBin = Bun.which("node");
  expect(nodeBin).toBeTruthy();
  const imported = Bun.spawnSync([
    nodeBin!,
    "-e",
    'import("./dist/cli.js").then(m => console.log(typeof m.compileSchemaFile))',
  ]);
  expect(imported.exitCode, imported.stderr.toString()).toBe(0);
  expect(imported.stdout.toString().trim()).toBe("function");

  for (const bin of [nodeBin!, process.execPath]) {
    const help = Bun.spawnSync([bin, "dist/cli.js", "--help"]);
    expect(help.exitCode, help.stderr.toString()).toBe(0);
    expect(help.stdout.toString()).toContain("Usage: schemora");
  }
});

test("in-file scanner handles ES import attributes, inline type specifiers, arrow-typed declarations, and ASI comments", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-scanner-"));
  try {
    // 1. ES import attributes (`with { type: "json" }`) must not be split by preamble insertion
    await fs.writeFile(path.join(dir, "x.json"), JSON.stringify({ min: 5 }));
    const attrFile = path.join(dir, "attr.ts");
    const attrSrc =
      imports +
      'import data from "./x.json" with { type: "json" };\nexport const P = s.compile(s.int({ min: data.min }));\n';
    const attrRes = await transformInFileCompile(attrSrc, attrFile, opts);
    expect(attrRes).not.toBeNull();
    await fs.writeFile(attrFile, attrRes!.code);
    const attrMod = (await import(attrFile)) as {
      P: { is: (v: unknown) => boolean; mode: string };
    };
    expect(attrMod.P.mode).toBe("aot");
    expect(attrMod.P.is(4)).toBe(false);
    expect(attrMod.P.is(5)).toBe(true);

    // 2. Inline `import { type s }` must NOT register runtime `s` compile binding
    const typeOnlySrc = `import { type s } from ${JSON.stringify(opts.coreImport)};
const local = { compile: (x: unknown) => x };
export const X = (local as unknown as typeof s).compile(1);
export const Y = s.compile(1);
`;
    expect(
      await transformInFileCompile(typeOnlySrc, path.join(dir, "type-only.ts"), {
        ...opts,
        strictAot: false,
      }),
    ).toBeNull();

    // 3. Arrow functions inside type annotations and generic type arguments preserve moduleScope: true
    await withModule(
      `type Schema<T> = { readonly __t?: T };
const S = s.int();
export const P: { is: (v: unknown) => v is number; mode: "aot" | "ref" } = s.compile(s.int());
export const Q = s.compile<Schema<(x: number) => boolean>>(S);`,
      (mod) => {
        const p = mod.P as { is: (v: unknown) => boolean; mode: string };
        const q = mod.Q as { is: (v: unknown) => boolean; mode: string };
        expect(p.mode).toBe("aot");
        expect(p.is(3)).toBe(true);
        expect(p.is("3")).toBe(false);
        expect(q.mode).toBe("aot");
        expect(q.is(7)).toBe(true);
      },
    );

    // 4. ASI newline followed by comment before export must not drop declaration `A`
    await withModule(
      `const A = s.int()
// note
export const P = s.compile(A)`,
      (mod) => {
        const p = mod.P as { is: (v: unknown) => boolean; mode: string };
        expect(p.mode).toBe("aot");
        expect(p.is(10)).toBe(true);
        expect(p.is("10")).toBe(false);
      },
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("in-file tree-shaking rewrites schema root for mode fields and regex patterns and leaves sourceDir spotless", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-treeshake-"));
  try {
    const schemaImport = path.resolve("src/schema/index.ts");
    const appFile = path.join(dir, "app.ts");
    const spyFile = path.join(dir, "spy.ts");
    await fs.writeFile(
      spyFile,
      `import fs from "node:fs";
import path from "node:path";
export const entriesDuringEval = fs.readdirSync(${JSON.stringify(dir)});
export const minLen = entriesDuringEval.some((name) => name.startsWith(".schemora-eval-")) ? 999 : 1;
`,
    );

    const src =
      imports +
      `import { minLen } from "./spy.ts";
export const WithMode = s.compile(s.object({ mode: s.literal("a") }).refine(v => v.mode === "a"));
export const WithRegex = s.compile(s.string({ pattern: /^a/, min: minLen }).refine(v => v.length > 0));
`;
    await fs.writeFile(appFile, src);
    const res = await transformInFileCompile(src, appFile, {
      ...opts,
      schemaImport,
    });
    expect(res).not.toBeNull();
    expect(res!.compiledCount).toBe(2);
    // Both compile sites should rewrite `s.` to the pure schema alias for tree-shaking
    expect(res!.code).toContain(JSON.stringify(schemaImport));
    expect(res!.code).toContain("_extractDeps(__schemoraImport_s.object(");
    expect(res!.code).toContain("_extractDeps(__schemoraImport_s.string(");

    await fs.writeFile(appFile, res!.code);
    const mod = (await import(appFile)) as {
      WithMode: { is: (v: unknown) => boolean; mode: string };
      WithRegex: { is: (v: unknown) => boolean; mode: string };
    };
    expect(mod.WithMode.mode).toBe("aot");
    expect(mod.WithMode.is({ mode: "a" })).toBe(true);
    expect(mod.WithMode.is({ mode: "b" })).toBe(false);
    expect(mod.WithRegex.mode).toBe("aot");
    // minLen === 1 proves no `.schemora-eval-*` dotfile existed in sourceDir during eval
    expect(mod.WithRegex.is("abc")).toBe(true);
    expect(mod.WithRegex.is("b")).toBe(false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("bundler plugins filter non-JS/TS files in Rollup transform and scope Bun/esbuild in-file onLoad to namespace file", async () => {
  // 1. Rollup/Vite transform skips non-JS/TS files such as .css even if they contain real compile calls
  const rollup = schemoraRollupPlugin({ ...opts, strictAot: true });
  const cssCode = `${imports}\n.compile { content: "x"; }\nexport const P = s.compile(s.int());\n`;
  expect(await rollup.transform!.call({}, cssCode, "/tmp/styles.css")).toBeNull();
  expect(await rollup.transform!.call({}, cssCode, "/tmp/styles.css?inline")).toBeNull();

  // Rollup resolveId strips `?query` from importer before computing dirname
  expect(rollup.resolveId("./schema.ts?aot", "/tmp/proj/src/app.ts?v=1&url=/nested/dir")).toBe(
    `\0schemora-aot:${path.resolve("/tmp/proj/src/schema.ts")}`,
  );

  // Rollup handleHotUpdate deduplicates overlapping modules
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-hmr-dedup-"));
  try {
    const dep = path.join(dir, "dep.ts");
    const app = path.join(dir, "app.ts");
    await fs.writeFile(dep, `${imports}export const Item = s.int();`);
    const appSrc = `${imports}import { Item } from "./dep.ts";\nexport const P = s.compile(Item);`;
    const hmrPlugin = schemoraRollupPlugin(opts);
    await hmrPlugin.transform!.call({}, appSrc, app);
    const appMod = { id: app };
    const depMod = { id: dep };
    const hot = hmrPlugin.handleHotUpdate!({
      file: dep,
      modules: [depMod, depMod, appMod],
      server: { moduleGraph: { getModuleById: (id) => (id === app ? appMod : undefined) } },
    });
    // appMod was already in ctx.modules, so no new module needs to be appended
    expect(hot).toBeUndefined();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  // 2. esbuild in-file onLoad explicitly declares `namespace: "file"`
  const esbuildLoadFilters: Array<{ filter: RegExp; namespace?: string }> = [];
  schemoraEsbuildPlugin(opts).setup({
    onResolve() {},
    onLoad(filterOpts) {
      esbuildLoadFilters.push({
        filter: filterOpts.filter,
        ...(filterOpts.namespace !== undefined ? { namespace: filterOpts.namespace } : {}),
      });
    },
  });
  const esbuildInFile = esbuildLoadFilters.find((f) => f.namespace !== "schemora-aot");
  expect(esbuildInFile?.namespace).toBe("file");

  // 3. Bun in-file onLoad explicitly declares `namespace: "file"`
  const bunLoadFilters: Array<{ filter: RegExp; namespace?: string }> = [];
  const bunPlugin = schemoraBunPlugin(opts);
  await bunPlugin.setup({
    onResolve() {},
    onLoad(filterOpts: { filter: RegExp; namespace?: string }) {
      bunLoadFilters.push({
        filter: filterOpts.filter,
        ...(filterOpts.namespace !== undefined ? { namespace: filterOpts.namespace } : {}),
      });
    },
  } as unknown as Parameters<typeof bunPlugin.setup>[0]);
  const bunInFile = bunLoadFilters.find((f) => f.namespace !== "schemora-aot");
  expect(bunInFile?.namespace).toBe("file");
});

test("hardened scanner handles multi-declarators, nested destructuring, leading comments, function param braces, mutations, and cross-whitespace member access", async () => {
  const schemaImport = path.resolve("src/schema/index.ts");

  // Multi-declarator, leading block comment, nested destructuring with default parens, and function with destructured params + object return type
  await withModule(
    `/* leading comment */ const Base = s.int({ min: 1 }), Bounded = Base.optional();
const cfg = { nested: { pair: [undefined, { limit: 3 }] } };
const { nested: { pair: [First = s.int({ min: (1 + 1) }), { limit: Limit = 0 }] = [] } = {} } = cfg;
function makeLimit({ offset = 1 }: { offset?: number }): { min: number } { return { min: Limit + offset }; }
async function unusedAsync() { return 1; }
function* unusedGen() { yield 1; }
abstract class BaseTag { static readonly tag = "ok"; }
export const Multi = s.compile(s.object({ a: Bounded, b: First, c: s.int(makeLimit({ offset: 2 })) }));
`,
    (mod) => {
      const m = mod.Multi as { is: (v: unknown) => boolean; mode: string };
      expect(m.mode).toBe("aot");
      expect(m.is({ a: 1, b: 2, c: 5 })).toBe(true);
      expect(m.is({ a: 1, b: 2, c: 4 })).toBe(false);
    },
  );

  // Extended mutation detection (`??=`, `||=`, `&&=`, `**=`, `<<=`, `>>=`, `>>>=`, prefix `++`/`--`, `delete`)
  for (const mutation of [
    "opts.min ??= 4",
    "opts.min ||= 4",
    "opts.min &&= 4",
    "opts.min **= 2",
    "opts.min <<= 2",
    "opts.min >>= 0",
    "opts.min >>>= 0",
    "++opts.min",
    "--opts.min",
    "delete opts.min",
  ]) {
    const src = `${imports}const opts: { min?: number } = { min: 2 };\n${mutation};\nexport const P = s.compile(s.int(opts));\n`;
    await expect(
      transformInFileCompile(src, path.resolve("mut.ts"), {
        ...opts,
        onDiagnostic: () => {},
      }),
    ).rejects.toThrow(/strictAot/);
  }

  // Cross-whitespace member access `obj.\n s.compile(...)` is NOT treated as top-level `s.compile`
  const memberSrc = `${imports}const obj = { s: { compile: (x: unknown) => x } };\nexport const X = obj.\n  s.compile(123);\n`;
  expect(hasCandidateCompileCall(memberSrc, process.cwd(), opts.coreImport)).toBe(false);
  expect(await transformInFileCompile(memberSrc, path.resolve("member.ts"), opts)).toBeNull();

  // Pure static precheck rejects comments and non-schemora `compile()` calls
  expect(hasCandidateCompileCall("// s.compile(s.int())")).toBe(false);
  expect(hasCandidateCompileCall('import { compile } from "other"; compile(1);')).toBe(false);
  expect(
    hasCandidateCompileCall('import { s } from "schemora"; export const P = s.compile(s.int());'),
  ).toBe(true);

  // Namespace import tree-shaking (`Sc.s.*`)
  const nsDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-ns-"));
  try {
    const nsFile = path.join(nsDir, "ns.ts");
    const nsSrc = `import * as Sc from ${JSON.stringify(opts.coreImport)};
export const NsMode = Sc.s.compile(Sc.s.object({ mode: Sc.s.literal("a") }).refine(v => v.mode === "a"));
`;
    const nsRes = await transformInFileCompile(nsSrc, nsFile, { ...opts, schemaImport });
    expect(nsRes).not.toBeNull();
    expect(nsRes!.code).toContain(JSON.stringify(schemaImport));
    expect(nsRes!.code).toContain("_extractDeps(__schemoraImport_s.object(");
  } finally {
    await fs.rm(nsDir, { recursive: true, force: true });
  }
});

test("tsconfig paths supports JSONC string safety, extends + configDir, baseUrl without paths, and Node resolve hook parity", async () => {
  // 1. String-safe JSONC stripping preserves `, ]` and `, }` inside JSON string literals
  const stripped = stripJsonComments(`{
    // comment
    "keep": "hello, ] and , }", /* inline */
    "arr": [1, 2, /* trailing */ ],
  }`);
  expect(JSON.parse(stripped)).toEqual({ keep: "hello, ] and , }", arr: [1, 2] });

  // 2. Real Node runtime resolves tsconfig extends + ${configDir} + baseUrl + extensionless .ts + NodeNext .js -> .ts
  //    AND handles uncloneable diagnostic causes + CLI `--max-depth 5`
  const nodeBin = Bun.which("node");
  expect(nodeBin).toBeTruthy();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-node-resolve-"));
  try {
    await fs.mkdir(path.join(dir, "node_modules"), { recursive: true });
    await fs.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");
    await fs.mkdir(path.join(dir, "shared"), { recursive: true });
    await fs.mkdir(path.join(dir, "lib"), { recursive: true });

    await fs.writeFile(
      path.join(dir, "tsconfig.base.json"),
      `{
        // Base tsconfig with \${configDir} and trailing commas
        "compilerOptions": {
          "baseUrl": "\${configDir}/lib",
          "paths": {
            "@shared/*": ["\${configDir}/shared/*"],
          },
        },
      }`,
    );
    await fs.writeFile(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ extends: "./tsconfig.base.json" }),
    );
    await fs.writeFile(
      path.join(dir, "shared", "leaf.ts"),
      'import { s } from "schemora";\nexport const Leaf = s.int({ min: 10 });\n',
    );
    await fs.writeFile(path.join(dir, "lib", "helper.ts"), "export const maxVal: number = 20;\n");
    await fs.writeFile(
      path.join(dir, "schema.ts"),
      `import { s } from "schemora";
import { Leaf } from "@shared/leaf";
import { maxVal } from "./lib/helper.js";
export const Bounded = s.object({ v: Leaf, cap: s.int({ max: maxVal }) });
`,
    );
    await fs.writeFile(
      path.join(dir, "app.ts"),
      `import { s } from "schemora";
import { Leaf } from "@shared/leaf";
import { maxVal } from "helper";
export const Plan = s.compile(s.object({ v: Leaf, cap: s.int({ max: maxVal }) }));
`,
    );
    await fs.writeFile(
      path.join(dir, "uncloneable.ts"),
      `import { s } from "schemora";
const bad = (() => { throw { fn: () => 1 }; })();
export const Bad = s.compile(s.int({ min: bad }));
`,
    );

    // Verify space-separated `--max-depth 5` in CLI
    const cliOut = path.join(dir, "schema.gen.mjs");
    const cliRes = Bun.spawnSync(
      [
        nodeBin!,
        path.resolve("dist/cli.js"),
        path.join(dir, "schema.ts"),
        cliOut,
        "--max-depth",
        "5",
      ],
      { cwd: dir },
    );
    expect(cliRes.exitCode, cliRes.stderr.toString()).toBe(0);
    expect(cliRes.stdout.toString()).toContain("maxDepth=5");

    const runner = path.join(dir, "verify-node.mjs");
    await fs.writeFile(
      runner,
      `import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { schemoraRollupPlugin } from "schemora/unplugin";

const dir = process.cwd();
const plugin = schemoraRollupPlugin({ strictAot: true });

// 1. ?aot load via Node registerHooks resolves @shared/leaf (tsconfig extends + configDir) and ./lib/helper.js -> .ts
const id = plugin.resolveId("./schema.ts?aot", path.join(dir, "index.ts"));
const modCode = await plugin.load(id);
assert.ok(modCode && modCode.includes("export function isBounded"));

// 2. in-file transform resolves @shared/leaf AND baseUrl helper in Node worker without leaving dotfiles in sourceDir
const appSrc = await fs.readFile(path.join(dir, "app.ts"), "utf8");
const tr = await plugin.transform(appSrc, path.join(dir, "app.ts"));
assert.ok(tr && tr.code.includes('mode: "aot"'));
const dirEntries = await fs.readdir(dir);
assert.ok(!dirEntries.some((n) => n.startsWith(".schemora-eval-")));

// 3. Uncloneable thrown error object does NOT crash worker postMessage with DataCloneError
const diags = [];
const fallbackPlugin = schemoraRollupPlugin({ strictAot: false, onDiagnostic: (d) => diags.push(d) });
const badSrc = await fs.readFile(path.join(dir, "uncloneable.ts"), "utf8");
const badRes = await fallbackPlugin.transform(badSrc, path.join(dir, "uncloneable.ts"));
assert.equal(badRes, null);
assert.ok(diags.some((d) => d.level === "warn"));
`,
    );
    const nodeRun = Bun.spawnSync(
      [nodeBin!, "--input-type", "module", "-e", 'await import("./verify-node.mjs")'],
      { cwd: dir },
    );
    expect(nodeRun.exitCode, nodeRun.stderr.toString() + nodeRun.stdout.toString()).toBe(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  // 3. sanitizeExecArgv strips paired & inspect flags without leaving orphan values
  expect(
    sanitizeExecArgv([
      "--input-type",
      "module",
      "-e",
      "console.log(1)",
      "--inspect=9229",
      "--expose-gc",
      "--max-old-space-size=4096",
    ]),
  ).toEqual(["--max-old-space-size=4096"]);
});

test("T9-fix #1 & #7: generic const initializers, atomic const commit, and type predicate functions", async () => {
  // #1: Map<string, number>, satisfies Record<string, number>, as Record<string, number>, generic arrow <A, B>, plus comparison commas
  await withModule(
    `const boundsMap = new Map<string, number>([["min", 5]]);
const cfgSat = { min: 5 } satisfies Record<string, number>;
const cfgAs = { min: 6 } as Record<string, number>;
const pick = <A, B>(a: A, _b: B) => a;
const lo = 1 < 2 ? 3 : 9, hi = 4 > 3 ? 8 : 2;
function isCfg(x: unknown): x is { min: number } {
  return typeof x === "object" && x !== null && "min" in x;
}
function pickMin(raw: unknown): number {
  return isCfg(raw) ? raw.min : 0;
}
export const GenericDecls = s.compile(
  s.object({
    fromMap: s.int({ min: boundsMap.get("min")! }),
    fromSat: s.int(cfgSat),
    fromAs: s.int(cfgAs),
    fromArrow: s.int({ min: pick(7, "ignored") }),
    fromCmp: s.int({ min: lo, max: hi }),
    fromPred: s.int({ min: pickMin({ min: 4 }) }),
  }),
);
`,
    (mod) => {
      const check = mod.GenericDecls as { is: (v: unknown) => boolean; mode: string };
      expect(check.mode).toBe("aot");
      expect(
        check.is({
          fromMap: 5,
          fromSat: 5,
          fromAs: 6,
          fromArrow: 7,
          fromCmp: 5,
          fromPred: 4,
        }),
      ).toBe(true);
      expect(
        check.is({
          fromMap: 4,
          fromSat: 5,
          fromAs: 6,
          fromArrow: 7,
          fromCmp: 5,
          fromPred: 4,
        }),
      ).toBe(false);
      expect(
        check.is({
          fromMap: 5,
          fromSat: 5,
          fromAs: 6,
          fromArrow: 7,
          fromCmp: 9,
          fromPred: 4,
        }),
      ).toBe(false);
      expect(
        check.is({
          fromMap: 5,
          fromSat: 5,
          fromAs: 6,
          fromArrow: 7,
          fromCmp: 5,
          fromPred: 3,
        }),
      ).toBe(false);
    },
  );

  // Atomic const statement commit: malformed later declarator must not leak earlier partial entries
  const { decls: brokenDecls } = extractTopLevelDecls("const good = 1, broken;\n", [], new Set());
  expect(brokenDecls.has("good")).toBe(false);
  const { decls: emptyInitDecls } = extractTopLevelDecls("const good = 1, bad =;\n", [], new Set());
  expect(emptyInitDecls.has("good")).toBe(false);
});

test("T9-fix #2: callbacks with object return types or default-parameter schemas preserve executable s bindings", async () => {
  const schemaImport = path.resolve("src/schema/index.ts");

  await withModule(
    `export const MethodObjRet = s.compile(s.codec({
  name: "methodObjRet",
  wire: s.string(),
  domain: s.object({ n: s.int() }),
  decode(value: string): { n: number } {
    const parser = s.coerce.int();
    return { n: parser.parse(value) };
  },
  encode(value: { n: number }): string {
    return String(value.n);
  },
}));
export const FnObjRet = s.compile(s.int().refine(function(v: number): { ok: boolean }["ok"] {
  const guard = s.int({ min: 2 });
  return guard.is(v);
}));
export const ArrowDefault = s.compile(
  s.string().refine((v, guard = s.string({ min: 3 })) => guard.is(v)),
);
export const FnDefault = s.compile(
  s.string().refine(function(v, guard = s.string({ min: 3 })) {
    return guard.is(v);
  }),
);
export const MethodDefault = s.compile(s.codec({
  name: "methodDefault",
  wire: s.string(),
  domain: s.object({ n: s.int() }),
  decode(value: string, parser = s.coerce.int()): { n: number } {
    return { n: parser.parse(value) };
  },
  encode(value: { n: number }): string {
    return String(value.n);
  },
}));
export const MethodFnRet = s.compile(s.codec({
  name: "methodFnRet",
  wire: s.string(),
  domain: s.object({ n: s.int() }),
  decode(value: string): { n: number } | { n: number; tag?: string } {
    const fn = ((v: string): (x: number) => { n: number } => {
      const p = s.coerce.int();
      return (offset) => ({ n: p.parse(v) + offset });
    })(value);
    return fn(1);
  },
  encode(value: { n: number }): string {
    return String(value.n);
  },
}));
`,
    (mod) => {
      const m = mod.MethodObjRet as { decode: (v: string) => unknown; mode: string };
      const f = mod.FnObjRet as { is: (v: number) => boolean; mode: string };
      const a = mod.ArrowDefault as { is: (v: string) => boolean; mode: string };
      const fd = mod.FnDefault as { is: (v: string) => boolean; mode: string };
      const md = mod.MethodDefault as { decode: (v: string) => unknown; mode: string };
      const mf = mod.MethodFnRet as { decode: (v: string) => unknown; mode: string };
      expect(m.mode).toBe("aot");
      expect(m.decode("42")).toEqual({ ok: true, value: { n: 42 } });
      expect(f.mode).toBe("aot");
      expect(f.is(2)).toBe(true);
      expect(f.is(1)).toBe(false);
      expect(a.mode).toBe("aot");
      expect(a.is("abc")).toBe(true);
      expect(a.is("ab")).toBe(false);
      expect(fd.mode).toBe("aot");
      expect(fd.is("abc")).toBe(true);
      expect(fd.is("ab")).toBe(false);
      expect(md.mode).toBe("aot");
      expect(md.decode("7")).toEqual({ ok: true, value: { n: 7 } });
      expect(mf.mode).toBe("aot");
      expect(mf.decode("7")).toEqual({ ok: true, value: { n: 8 } });
    },
  );

  // Positive control: callbacks with object return types that do NOT use `s` still tree-shake to pure schema alias
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-pure-cb-"));
  try {
    const file = path.join(dir, "app.ts");
    const src =
      imports +
      `export const PureCb = s.compile(s.codec({
  name: "pureCb",
  wire: s.string(),
  domain: s.object({ n: s.int() }),
  decode(value: string): { n: number } { return { n: Number(value) }; },
  encode(value: { n: number }): string { return String(value.n); },
}));
`;
    const res = await transformInFileCompile(src, file, { ...opts, schemaImport });
    expect(res).not.toBeNull();
    expect(res!.code).toContain("_extractDeps(__schemoraImport_s.codec(");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("T9-fix #3: Node worker handles onDiagnostic throwing without crashing the process", async () => {
  const nodeBin = Bun.which("node");
  expect(nodeBin).toBeTruthy();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-worker-err-"));
  try {
    await fs.mkdir(path.join(dir, "node_modules"), { recursive: true });
    await fs.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");
    const appFile = path.join(dir, "bad.ts");
    const badSrc = `import { s } from "schemora";
let dyn = 1;
dyn = 2;
export const P = s.compile(s.int({ min: dyn }));
`;
    await fs.writeFile(appFile, badSrc);
    const script = path.join(dir, "run.mjs");
    await fs.writeFile(
      script,
      `import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { schemoraRollupPlugin } from "schemora/unplugin";

const appFile = path.join(process.cwd(), "bad.ts");
const src = await fs.readFile(appFile, "utf8");

// 1. Deterministic check: non-strict worker sends diagnostic and completes, so onDiagnostic always fires and throws cleanly
const nonStrict = schemoraRollupPlugin({
  strictAot: false,
  onDiagnostic() {
    throw new Error("abort-on-diagnostic");
  },
});
let nonStrictErr = null;
try {
  await nonStrict.transform(src, appFile);
} catch (err) {
  nonStrictErr = err;
}
assert.ok(nonStrictErr instanceof Error);
assert.equal(nonStrictErr.message, "abort-on-diagnostic");

// 2. Concurrent worker error check: strictAot worker emits diagnostic and throws immediately;
// regardless of message vs error delivery order, the rejection is handled without crashing the process
const strict = schemoraRollupPlugin({
  strictAot: true,
  onDiagnostic() {
    const until = Date.now() + 50;
    while (Date.now() < until) {}
    throw new Error("abort-on-diagnostic");
  },
});
let strictErr = null;
try {
  await strict.transform(src, appFile);
} catch (err) {
  strictErr = err;
}
assert.ok(strictErr instanceof Error);
assert.ok(
  strictErr.message === "abort-on-diagnostic" || strictErr.message.includes("strictAot"),
  strictErr.message,
);
await new Promise((r) => setTimeout(r, 50));
`,
    );
    const run = Bun.spawnSync([nodeBin!, script], { cwd: dir });
    expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("T9-fix #4: malformed array/object destructuring never hangs parseBindingPattern", () => {
  expect(extractPatternBindingNames("[a.b]")).toEqual([]);
  expect(extractPatternBindingNames("[1]")).toEqual([]);
  expect(extractPatternBindingNames("[...1]")).toEqual([]);
  expect(extractPatternBindingNames("{ a.b }")).toEqual([]);
  expect(extractPatternBindingNames("{ 1 }")).toEqual([]);
  expect(extractPatternBindingNames("{ ...1 }")).toEqual([]);

  const { decls } = extractTopLevelDecls(
    "const [a.b] = x;\nconst [1] = y;\nconst { c.d } = z;\nconst ok = 42;\n",
    [],
    new Set(),
  );
  expect(decls.has("ok")).toBe(true);
  expect(decls.has("a")).toBe(false);
  expect(decls.has("c")).toBe(false);
});

test("T9-fix #5: extensionless CLI invocation runs help while programmatic import stays silent", () => {
  const nodeBin = Bun.which("node");
  expect(nodeBin).toBeTruthy();

  for (const cmd of [
    [nodeBin!, "dist/cli", "--help"],
    [nodeBin!, "dist/cli.js", "--help"],
    [process.execPath, "dist/cli", "--help"],
  ]) {
    const res = Bun.spawnSync(cmd);
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    expect(res.stdout.toString()).toContain("Usage: schemora");
  }

  const imported = Bun.spawnSync([
    nodeBin!,
    "-e",
    'const m = await import("./dist/cli.js"); console.log(typeof m.compileSchemaFile)',
  ]);
  expect(imported.exitCode, imported.stderr.toString()).toBe(0);
  expect(imported.stdout.toString().trim()).toBe("function");
});

test("T9-fix #6: Node resolve hook handles '.' / '..' directory imports and virtual anchorDir does not throw ENOENT", async () => {
  const nodeBin = Bun.which("node");
  expect(nodeBin).toBeTruthy();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-dir-import-"));
  try {
    await fs.mkdir(path.join(dir, "node_modules"), { recursive: true });
    await fs.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");
    await fs.mkdir(path.join(dir, "sub"), { recursive: true });
    await fs.writeFile(path.join(dir, "index.ts"), "export const parentMin = 10;\n");
    await fs.writeFile(path.join(dir, "sub.ts"), "export const localMax = 999;\n");
    await fs.writeFile(path.join(dir, "sub", "index.ts"), "export const localMax = 20;\n");
    await fs.writeFile(
      path.join(dir, "sub", "schema.ts"),
      `import { s } from "schemora";
import { localMax } from ".";
import { parentMin } from "..";
export const Range = s.int({ min: parentMin, max: localMax });
`,
    );

    const script = path.join(dir, "check-dir-import.mjs");
    await fs.writeFile(
      script,
      `import assert from "node:assert/strict";
import path from "node:path";
import { schemoraRollupPlugin } from "schemora/unplugin";

const dir = process.cwd();
const plugin = schemoraRollupPlugin({ strictAot: true });
const id = plugin.resolveId("./sub/schema.ts?aot", path.join(dir, "entry.ts"));
const code = await plugin.load(id);
assert.ok(code && code.includes("export function isRange"));
assert.ok(code.includes("10") && code.includes("20") && !code.includes("999"));
`,
    );
    const nodeRun = Bun.spawnSync([nodeBin!, script], { cwd: dir });
    expect(nodeRun.exitCode, nodeRun.stdout.toString() + nodeRun.stderr.toString()).toBe(0);

    // Virtual non-existent anchorDir should NOT throw ENOENT
    const virtualFile = path.join(dir, "nonexistent-virtual-dir", "nested", "app.ts");
    const virtualRes = await transformInFileCompile(
      `${imports}export const Virtual = s.compile(s.int({ min: 1 }));\n`,
      virtualFile,
      opts,
    );
    expect(virtualRes).not.toBeNull();
    expect(virtualRes!.compiledCount).toBe(1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("T9-fix #8: package exports follow condition order, suffix tie-break, multi-* replacement, and invalid extends safety", async () => {
  const nodeBin = Bun.which("node");
  expect(nodeBin).toBeTruthy();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-exports-"));
  try {
    // Malformed tsconfig extends must not throw
    await fs.writeFile(
      path.join(dir, "tsconfig.base.json"),
      JSON.stringify({ compilerOptions: { paths: { "@ok/*": ["./src/*"] } } }),
    );
    await fs.writeFile(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ extends: 123, compilerOptions: { paths: { "@local/*": ["./src/*"] } } }),
    );
    const cfg1 = loadTsConfigPathsSync(dir);
    expect(cfg1?.paths.map((p) => p.prefix)).toEqual(["@local/"]);

    await fs.writeFile(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ extends: [42, null, "./tsconfig.base.json"] }),
    );
    const cfg2 = loadTsConfigPathsSync(dir);
    expect(cfg2?.paths.map((p) => p.prefix)).toEqual(["@ok/"]);

    // Package exports: declaration condition order (`node` before `import`), suffix tie-break (`./*.min` vs `./*`), multi-`*` target
    const condPkg = path.join(dir, "node_modules", "cond-pkg");
    await fs.mkdir(condPkg, { recursive: true });
    await fs.writeFile(
      path.join(condPkg, "package.json"),
      JSON.stringify({
        name: "cond-pkg",
        exports: {
          ".": {
            node: "./node.mjs",
            import: "./browser.mjs",
          },
        },
      }),
    );
    await fs.writeFile(path.join(condPkg, "node.mjs"), "export const min = 11;\n");
    await fs.writeFile(path.join(condPkg, "browser.mjs"), "export const min = 99;\n");

    const patPkg = path.join(dir, "node_modules", "pat-pkg");
    await fs.mkdir(path.join(patPkg, "generic"), { recursive: true });
    await fs.mkdir(path.join(patPkg, "minified", "foo"), { recursive: true });
    await fs.writeFile(
      path.join(patPkg, "package.json"),
      JSON.stringify({
        name: "pat-pkg",
        exports: {
          "./*": "./generic/*.mjs",
          "./*.min": "./minified/*/bundle-*.mjs",
        },
      }),
    );
    await fs.writeFile(path.join(patPkg, "generic", "foo.min.mjs"), "export const max = 999;\n");
    await fs.writeFile(
      path.join(patPkg, "minified", "foo", "bundle-foo.mjs"),
      "export const max = 22;\n",
    );

    const checkScript = path.join(dir, "check-exports.mjs");
    await fs.writeFile(
      checkScript,
      `import assert from "node:assert/strict";
import path from "node:path";
import { resolveBarePackageSync } from ${JSON.stringify(pathToFileURL(path.resolve("src/driver/tsconfig-paths.ts")).href)};

const dir = process.cwd();
assert.equal(resolveBarePackageSync("cond-pkg", dir), path.join(dir, "node_modules", "cond-pkg", "node.mjs"));
assert.equal(
  resolveBarePackageSync("pat-pkg/foo.min", dir),
  path.join(dir, "node_modules", "pat-pkg", "minified", "foo", "bundle-foo.mjs"),
);
`,
    );
    const run = Bun.spawnSync([nodeBin!, checkScript], { cwd: dir });
    expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("T9-fix #9: unplugin generationById does not retain unbounded entries for non-compile files", async () => {
  const plugin = schemoraRollupPlugin(opts);
  const pad = "x".repeat(16_384);
  Bun.gc(true);
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 4000; i++) {
    const res = await plugin.transform!.call({}, "export const value = 1;", `/tmp/${pad}-${i}.ts`);
    expect(res).toBeNull();
  }
  Bun.gc(true);
  const deltaMb = (process.memoryUsage().heapUsed - before) / (1024 * 1024);
  // Retaining 4000 x 16KB keys in generationById leaks >64MB; skipping non-compile files keeps delta near 0MB
  expect(deltaMb).toBeLessThan(20);

  // Concurrent race: removing compile call while an earlier transform is in flight must not re-add stale deps
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-race-"));
  try {
    const dep = path.join(dir, "dep.ts");
    const app = path.join(dir, "app.ts");
    await fs.writeFile(dep, `${imports}export const Item = s.int();`);
    const withCompile = `${imports}import { Item } from "./dep.ts";\nexport const P = s.compile(Item);`;
    const inFlight = plugin.transform!.call({}, withCompile, app);
    const newer = await plugin.transform!.call({}, "export const plain = 1;", app);
    expect(newer).toBeNull();
    await inFlight;
    const affected = plugin.handleHotUpdate!({
      file: dep,
      modules: [],
      server: { moduleGraph: { getModuleById: (id) => ({ id }) } },
    });
    expect(affected).toBeUndefined();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
