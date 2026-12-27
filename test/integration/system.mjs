import { strict as assert } from "node:assert";
import { Hono } from "hono";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { s } from "schemora";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const shape =
  's.object({items:s.array(s.object({qty:s.codec.intString({min:1,message:"请输入正整数"})}))})';
await writeFile(
  "order.ts",
  'import{s}from"schemora";\nexport const Order=s.compile(' + shape + ",{strictAot:true});",
);
if (typeof Bun === "undefined") {
  const { schemoraEsbuildPlugin, schemoraVitePlugin } = await import("schemora/unplugin");
  const es = await import("esbuild");
  await es.build({
    entryPoints: ["order.ts"],
    platform: "browser",
    format: "esm",
    bundle: true,
    outfile: "esbuild.mjs",
    plugins: [schemoraEsbuildPlugin({ strictAot: true })],
  });
  const vite = await import("vite");
  await vite.build({
    configFile: false,
    logLevel: "error",
    plugins: [schemoraVitePlugin({ strictAot: true })],
    build: {
      lib: { entry: join(process.cwd(), "order.ts"), formats: ["es"], fileName: () => "vite.mjs" },
    },
  });
}
const ref = s.object({
  items: s.array(s.object({ qty: s.codec.intString({ min: 1, message: "请输入正整数" }) })),
});
for (const file of [null, "./esbuild.mjs", "./dist/vite.mjs"]) {
  const order = file ? (await import(pathToFileURL(join(process.cwd(), file)).href)).Order : ref;
  assert.equal(order.mode, file ? "aot" : "ref");
  const resolver = standardSchemaResolver(order);
  const app = new Hono();
  app.post("/checkout", async (c) => {
    const r = order.decode(await c.req.json());
    return r.ok ? c.json(r.value) : c.json(r.issues, 422);
  });
  for (const n of [1, 3, 10])
    for (const qty of ["1", "2", "0", "x", undefined]) {
      const payload = {
        items: Array.from({ length: n }, (_, i) => ({ qty: i === n - 1 ? qty : "1", omit: i })),
      };
      const result = await resolver(
        payload,
        {},
        { criteriaMode: "all", fields: {}, shouldUseNativeValidation: false },
      );
      const response = await app.request("/checkout", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const value = await response.json();
      if (Number(qty) > 0) {
        assert.equal(response.status, 200);
        const expected = { items: payload.items.map(({ qty }) => ({ qty: Number(qty) })) };
        assert.deepEqual(value, expected);
        assert.deepEqual(result.values, expected);
      } else {
        assert.equal(response.status, 422);
        assert.deepEqual(value[0].path, ["items", n - 1, "qty"]);
        assert.equal(value[0].message, "请输入正整数");
        assert.equal(result.errors.items[n - 1].qty.message, "请输入正整数");
      }
    }
  console.log(
    process.versions.bun ?? process.versions.node,
    file ?? "direct",
    order.mode,
    "15 forms, 15 Hono requests passed",
  );
}
