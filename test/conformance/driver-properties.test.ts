import { loadFreshSchemaModule } from "../../src/driver/shared.ts";
import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { schemoraVitePlugin } from "../../src/driver/unplugin.ts";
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
    await fs.mkdir(bin, { recursive: true });
    await fs.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");
    await fs.symlink(path.resolve("dist/cli.js"), path.join(bin, "schemora"));
    await fs.symlink(Bun.which("node")!, path.join(bin, "node"));
    const run = (args: string[]) =>
      Bun.spawnSync(args, { cwd: dir, env: { ...process.env, PATH: bin } });
    for (const ext of ["mts", "mjs"]) {
      const input = "order.schema." + ext;
      const output = "order.generated." + ext;
      await fs.writeFile(
        path.join(dir, input),
        'import {s} from "schemora";export const Order=s.object({n:s.int().refine(x=>x>0)});',
      );
      const gen = run([path.join(bin, "schemora"), input, output, "--v8"]);
      expect(gen.exitCode, gen.stderr.toString()).toBe(0);
      const exec = run([
        path.join(bin, "node"),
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
