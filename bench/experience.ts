// One four-field order endpoint, bundled separately for every adapter.
// Run with Bun. The fresh-process timers exclude executable startup.
import { gzipSync } from "node:zlib";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { invalidOrderPool, inboundOrders, orderPool } from "./workloads.data.ts";
import { orderDecoders } from "./adapters.ts";
import { deepStrictEqual } from "node:assert";

const programs = {
  Ref: `import { s } from "schemora";
const order=s.object({id:s.string({min:1,max:36,pattern:/^[a-z0-9-]+$/}),status:s.enum(["pending","paid","shipped"]),amount:s.int({min:0}),note:s.string({max:200}).optional()});
export const decode=x=>{const r=order.decode(x);return r.ok?r.value:null};`,
  AOT: `import {decodeOrder} from "../workloads.gen.ts";
export const decode=x=>{const r=decodeOrder(x);return r.ok?r.value:null};`,
  Valibot: `import * as v from 'valibot';
const order=v.object({id:v.pipe(v.string(),v.minLength(1),v.maxLength(36),v.regex(/^[a-z0-9-]+$/)),status:v.picklist(["pending","paid","shipped"]),amount:v.pipe(v.number(),v.integer(),v.minValue(0)),note:v.optional(v.pipe(v.string(),v.maxLength(200)))});
export const decode=x=>{const r=v.safeParse(order,x);return r.success?r.output:null};`,
  Zod: `import {z} from 'zod';
const order=z.object({id:z.string().min(1).max(36).regex(/^[a-z0-9-]+$/),status:z.enum(["pending","paid","shipped"]),amount:z.int().min(0),note:z.string().max(200).optional()});
export const decode=x=>order.safeParse(x).data??null;`,
  ArkType: `import {type} from 'arktype';
const order=type({id:/^[a-z0-9-]{1,36}$/,status:"'pending' | 'paid' | 'shipped'",amount:"number.integer >= 0","note?":"string <= 200","+":"delete"});
export const decode=x=>{const r=order(x);return r instanceof type.errors?null:r};`,
  Effect: `import * as S from 'effect/Schema';import {isSuccess} from 'effect/Exit';
const order=S.decodeUnknownExit(S.Struct({id:S.String.check(S.isMinLength(1),S.isMaxLength(36),S.isPattern(/^[a-z0-9-]+$/)),status:S.Literals(["pending","paid","shipped"]),amount:S.Int.check(S.isGreaterThanOrEqualTo(0)),note:S.optionalKey(S.String.check(S.isMaxLength(200)))}));
export const decode=x=>{const r=order(x);return isSuccess(r)?r.value:null};`,
};
const normal = { id: "ord-73", status: "paid", amount: 599 };
const probes: Record<string, unknown> = {
  inherited: Object.assign(Object.create({ id: normal.id }) as object, {
    status: "paid",
    amount: 599,
  }),
  explicitUndefined: { ...normal, note: undefined },
  unsafeInteger: { ...normal, amount: 2 ** 53 },
  negative: { ...normal, amount: -1 },
  unknownStatus: { ...normal, status: "missing" },
  unknownField: { ...normal, internalMemo: "hidden" },
  nullPrototype: Object.assign(Object.create(null) as object, normal),
  numericString: { ...normal, amount: "599" },
  missingId: { amount: 599, status: "paid" },
  nullNote: { ...normal, note: null },
};
const dir = await mkdtemp(resolve("bench/.bundle-"));
try {
  for (const [name, program] of Object.entries(programs)) {
    const entry = join(dir, name + ".js");
    await writeFile(entry, program);
    const built = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      minify: true,
      format: "esm",
    });
    if (!built.success || built.outputs.length !== 1)
      throw new AggregateError(built.logs, `Build failed for ${name}`);
    const content = await built.outputs[0]!.text();
    const file = join(dir, name + ".mjs");
    await writeFile(file, content);
    const url = pathToFileURL(file).href;
    const { decode } = (await import(url)) as { decode: (x: unknown) => unknown };
    const adapter = orderDecoders[name as keyof typeof orderDecoders];
    for (const [i, x] of inboundOrders.entries()) {
      deepStrictEqual(decode(x), orderPool[i]);
      deepStrictEqual(decode(invalidOrderPool[i]), null);
    }
    const outcomes = Object.fromEntries(
      Object.entries(probes).map(([key, value]) => {
        const result = decode(value);
        deepStrictEqual(result, adapter(value));
        return [
          key,
          result === null ? "reject" : Object.hasOwn(result, "internalMemo") ? "leaked" : "accept",
        ];
      }),
    );
    const samples: Record<string, number[]> = {};
    for (const engine of ["bun", "node"]) {
      const elapsed: number[] = [];
      for (let i = 0; i < 7; i++) {
        const script = `const t=performance.now();const {decode}=await import(${JSON.stringify(url)});const result=decode(${JSON.stringify(normal)});if(result.amount!==599)throw Error("decode");console.log(performance.now()-t);`;
        const cmd =
          engine === "node" ? ["node", "--input-type=module", "-e", script] : ["bun", "-e", script];
        const run = Bun.spawnSync(cmd);
        if (run.exitCode !== 0) throw Error(run.stderr.toString());
        const ms = Number(run.stdout.toString());
        if (!(ms > 0)) throw Error("Invalid duration");
        elapsed.push(ms);
      }
      samples[engine] = elapsed;
    }
    console.log(
      JSON.stringify({
        name,
        minified: Buffer.byteLength(content),
        gzip: gzipSync(content).length,
        samples,
        outcomes,
      }),
    );
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
