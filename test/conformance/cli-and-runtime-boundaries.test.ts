import { describe, expect, test } from "bun:test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { schemoraBunPlugin } from "../../src/driver/bun-plugin.ts";
import { schemoraEsbuildPlugin, schemoraVitePlugin } from "../../src/driver/unplugin.ts";

describe("CLI, Node Worker Isolation, Bundler Hooks & Browser CSP/Worker Boundaries", () => {
  test("CLI supports --help/-h, --bun/--v8, --reject-redos, warnings, and rejects invalid arguments", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-cli-matrix-"));
    const cli = path.resolve("dist/cli.js");
    try {
      await fsp.mkdir(path.join(dir, "node_modules"), { recursive: true });
      await fsp.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");

      const runCli = (...args: string[]) =>
        Bun.spawnSync([process.execPath, cli, ...args], { cwd: dir });

      // --help and -h
      for (const flag of ["--help", "-h"]) {
        const res = runCli(flag);
        expect(res.exitCode).toBe(0);
        expect(res.stdout.toString()).toContain("Usage: schemora");
      }

      // Unknown flag, missing positional args, extra positional args
      const unknownFlag = runCli("--unknown-flag");
      expect(unknownFlag.exitCode).toBe(1);
      expect(unknownFlag.stderr.toString()).toContain("Unknown flag: --unknown-flag");

      expect(runCli().exitCode).toBe(1);
      expect(runCli("only-one.ts").exitCode).toBe(1);
      expect(runCli("a.ts", "b.ts", "c.ts").exitCode).toBe(1);

      // Valid --bun -> .ts and --v8 -> .mjs outputs
      const validSchema = path.join(dir, "ok.schema.ts");
      await fsp.writeFile(
        validSchema,
        'import { s } from "schemora";\nexport const User = s.object({ id: s.int(), url: s.url() });\n',
      );
      const outTs = path.join(dir, "ok.bun.gen.ts");
      const outMjs = path.join(dir, "ok.v8.gen.mjs");
      const bunRes = runCli(validSchema, outTs, "--bun");
      expect(bunRes.exitCode, bunRes.stderr.toString()).toBe(0);
      expect(bunRes.stdout.toString()).toContain("target=bun");
      const tsCheck = Bun.spawnSync(["bun", "check", "--no-script", outTs], { cwd: dir });
      expect(tsCheck.exitCode, tsCheck.stderr.toString()).toBe(0);

      const v8Res = runCli(validSchema, outMjs, "--v8");
      expect(v8Res.exitCode, v8Res.stderr.toString()).toBe(0);
      expect(v8Res.stdout.toString()).toContain("target=v8");
      const generatedMjs = (await import(outMjs)) as { isUser: (v: unknown) => boolean };
      expect(generatedMjs.isUser({ id: 1, url: "https://example.com" })).toBe(true);
      expect(generatedMjs.isUser({ id: 1, url: "http://example.com:99999" })).toBe(false);

      // ReDoS warning vs --reject-redos hard failure
      const redosSchema = path.join(dir, "redos.schema.ts");
      await fsp.writeFile(
        redosSchema,
        'import { s } from "schemora";\nexport const Evil = s.string({ pattern: /^(a+)+$/ });\n',
      );
      const warnRes = runCli(redosSchema, path.join(dir, "redos.warn.gen.mjs"));
      expect(warnRes.exitCode, warnRes.stderr.toString()).toBe(0);
      expect(warnRes.stderr.toString()).toContain("[schemora warning]");

      const rejectRes = runCli(redosSchema, path.join(dir, "redos.fail.gen.mjs"), "--reject-redos");
      expect(rejectRes.exitCode).not.toBe(0);

      // Module with no exported schemas fails cleanly
      const emptySchema = path.join(dir, "empty.schema.ts");
      await fsp.writeFile(emptySchema, "export const notASchema = 42;\n");
      const emptyRes = runCli(emptySchema, path.join(dir, "empty.gen.mjs"));
      expect(emptyRes.exitCode).not.toBe(0);
      expect(emptyRes.stderr.toString()).toContain("No exported schemas");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  test("schemoraEsbuildPlugin hooks and schemoraVitePlugin HMR tracking handle virtual, in-file, and stale watch cleanup", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-unplugin-hooks-"));
    try {
      await fsp.mkdir(path.join(dir, "node_modules"), { recursive: true });
      await fsp.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");

      const depFile = path.join(dir, "dep.ts");
      const entryFile = path.join(dir, "entry.ts");
      const plainFile = path.join(dir, "plain.ts");
      await fsp.writeFile(
        depFile,
        `import { s } from ${JSON.stringify(path.resolve("src/index.ts"))};\nexport const Id = s.int({ min: 1 });\n`,
      );
      await fsp.writeFile(
        entryFile,
        `import { s } from ${JSON.stringify(path.resolve("src/index.ts"))};\nimport { Id } from "./dep.ts";\nexport const Plan = s.compile(s.object({ id: Id }), { strictAot: true });\n`,
      );
      await fsp.writeFile(plainFile, "export const x = 1;\n");

      // Exercise schemoraEsbuildPlugin onResolve & both onLoad handlers (?aot + in-file)
      const resolvers: Array<{
        filter: RegExp;
        cb: (args: { path: string; resolveDir: string }) => { path: string; namespace: string };
      }> = [];
      const loaders: Array<{
        filter: RegExp;
        namespace?: string;
        cb: (args: { path: string }) => Promise<unknown>;
      }> = [];
      const esPlugin = schemoraEsbuildPlugin({
        strictAot: true,
        runtimeImport: path.resolve("src/runtime/index.ts"),
        coreImport: path.resolve("src/index.ts"),
      });
      esPlugin.setup({
        onResolve(opts, cb) {
          resolvers.push({ filter: opts.filter, cb });
        },
        onLoad(opts, cb) {
          loaders.push({
            filter: opts.filter,
            ...(opts.namespace !== undefined ? { namespace: opts.namespace } : {}),
            cb,
          });
        },
      });

      expect(resolvers.length).toBe(1);
      expect(loaders.length).toBe(2);
      const resolved = resolvers[0]!.cb({ path: "./dep.ts?aot", resolveDir: dir });
      expect(resolved).toEqual({ path: depFile, namespace: "schemora-aot" });

      const aotVirtual = (await loaders[0]!.cb({ path: depFile })) as {
        contents: string;
        loader: string;
        watchFiles: string[];
      };
      expect(aotVirtual.loader).toBe("js");
      expect(aotVirtual.contents).toContain("export function isId");
      expect(aotVirtual.watchFiles).toContain(depFile);

      const inFileLoader = loaders[1]!;
      expect(await inFileLoader.cb({ path: path.join(dir, "node_modules/pkg/a.ts") })).toBeNull();
      expect(await inFileLoader.cb({ path: plainFile })).toBeNull();
      const transformed = (await inFileLoader.cb({ path: entryFile })) as {
        contents: string;
        loader: string;
        watchFiles: string[];
      };
      expect(transformed.loader).toBe("ts");
      expect(transformed.contents).toContain('mode: "aot"');
      expect(transformed.watchFiles).toContain(entryFile);
      expect(transformed.watchFiles).toContain(depFile);

      // Exercise schemoraVitePlugin handleHotUpdate + stale watch cleanup when compile() is removed
      const vitePlugin = schemoraVitePlugin({
        strictAot: true,
        runtimeImport: path.resolve("src/runtime/index.ts"),
        coreImport: path.resolve("src/index.ts"),
      });
      const watched: string[] = [];
      const ctx = { addWatchFile: (f: string) => watched.push(f) };
      const entrySrc = await fsp.readFile(entryFile, "utf8");
      const tr = await vitePlugin.transform!.call(ctx, entrySrc, entryFile);
      expect(tr).not.toBeNull();
      expect(watched).toContain(depFile);

      const invalidated: string[] = [];
      const entryMod = { id: entryFile };
      const hot = vitePlugin.handleHotUpdate!({
        file: depFile,
        modules: [{ id: depFile }],
        server: {
          moduleGraph: {
            getModuleById: (id) => (id === entryFile ? entryMod : undefined),
            invalidateModule: (m) => {
              if (m.id) invalidated.push(m.id);
            },
          },
        },
      });
      expect(invalidated).toEqual([entryFile]);
      expect(hot).toEqual([{ id: depFile }, entryMod]);

      // Removing s.compile(...) clears dependency tracking so subsequent dep edits no longer invalidate entry
      expect(await vitePlugin.transform!.call(ctx, "export const x = 1;\n", entryFile)).toBeNull();
      const hotAfterCleanup = vitePlugin.handleHotUpdate!({
        file: depFile,
        modules: [{ id: depFile }],
        server: {
          moduleGraph: {
            getModuleById: (id) => (id === entryFile ? entryMod : undefined),
            invalidateModule: (m) => {
              if (m.id) invalidated.push(m.id);
            },
          },
        },
      });
      expect(hotAfterCleanup).toBeUndefined();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  test("Node worker_threads AOT build forwards warnings, diagnostics, strictAot failures, and empty-module errors", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-node-worker-"));
    const nodeBin = Bun.which("node");
    expect(nodeBin).toBeTruthy();
    try {
      await fsp.mkdir(path.join(dir, "node_modules"), { recursive: true });
      await fsp.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");

      await fsp.writeFile(
        path.join(dir, "warn.schema.mjs"),
        'import { s } from "schemora";\nexport const Warn = s.string({ pattern: /^(a+)+$/ });\n',
      );
      await fsp.writeFile(path.join(dir, "empty.schema.mjs"), "export const nope = 123;\n");
      await fsp.writeFile(
        path.join(dir, "dynamic.mjs"),
        'import { s } from "schemora";\nexport const Dyn = s.compile(globalThis.__missingSchema);\n',
      );
      await fsp.writeFile(
        path.join(dir, "boom.mjs"),
        'import { s } from "schemora";\nconst n = (() => { throw new Error("boom"); })();\nexport const Boom = s.compile(s.int({ min: n }));\n',
      );

      const runner = path.join(dir, "check-worker.mjs");
      await fsp.writeFile(
        runner,
        `import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { schemoraVitePlugin } from "schemora/unplugin";

const dir = process.cwd();

// 1. Worker forwards compile warnings via onWarning
const warnings = [];
const warnPlugin = schemoraVitePlugin({
  onWarning: (name, ws) => warnings.push({ name, count: ws.length }),
});
const resolvedWarn = warnPlugin.resolveId("./warn.schema.mjs?aot", path.join(dir, "app.mjs"));
const warnCode = await warnPlugin.load(resolvedWarn);
assert.ok(warnCode && warnCode.includes("export function isWarn"));
assert.equal(warnings.length, 1);
assert.equal(warnings[0].name, "Warn");
assert.ok(warnings[0].count >= 1);

// 2. Worker forwards both info (Ref fallback) and warn (eval error) diagnostics via onDiagnostic
const diagnostics = [];
const diagPlugin = schemoraVitePlugin({
  strictAot: false,
  onDiagnostic: (d) => diagnostics.push(d),
});
const dynSrc = await fs.readFile(path.join(dir, "dynamic.mjs"), "utf8");
assert.equal(await diagPlugin.transform(dynSrc, path.join(dir, "dynamic.mjs")), null);
assert.ok(diagnostics.some((d) => d.level === "info" && d.message.includes("Using Ref")));

const boomSrc = await fs.readFile(path.join(dir, "boom.mjs"), "utf8");
assert.equal(await diagPlugin.transform(boomSrc, path.join(dir, "boom.mjs")), null);
assert.ok(diagnostics.some((d) => d.level === "warn" && d.message.includes("boom")));

// 3. Worker rejects strictAot failure cleanly on both unresolvable and throwing expressions
const strictPlugin = schemoraVitePlugin({ strictAot: true });
await assert.rejects(
  () => strictPlugin.transform(dynSrc, path.join(dir, "dynamic.mjs")),
  /Cannot compile|strictAot|AOT/i,
);
await assert.rejects(
  () => strictPlugin.transform(boomSrc, path.join(dir, "boom.mjs")),
  /boom|Failed to evaluate/i,
);

// 4. Worker rejects schema module with no exported schemas
const resolvedEmpty = strictPlugin.resolveId("./empty.schema.mjs?aot", path.join(dir, "app.mjs"));
await assert.rejects(() => strictPlugin.load(resolvedEmpty), /No exported schemas/);
`,
      );

      const proc = Bun.spawnSync([nodeBin!, runner], { cwd: dir });
      expect(proc.exitCode, proc.stderr.toString() + proc.stdout.toString()).toBe(0);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  test("browser-targeted bundle runs under strict V8 CSP (--disallow-code-generation-from-strings) and inside a real Web Worker", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "schemora-browser-csp-"));
    const nodeBin = Bun.which("node");
    expect(nodeBin).toBeTruthy();
    try {
      await fsp.mkdir(path.join(dir, "node_modules"), { recursive: true });
      await fsp.symlink(process.cwd(), path.join(dir, "node_modules", "schemora"), "dir");

      const entry = path.join(dir, "browser-app.ts");
      await fsp.writeFile(
        entry,
        `import { s, flattenIssues } from "schemora";
import { asyncSchema } from "schemora/async";
import { toStandardSchema } from "schemora/standard";

const Payload = s.compile(
  s.object({
    url: s.url(),
    meta: s.json(),
    raw: s.codec.jsonString(s.object({ count: s.int({ min: 1 }) })),
    avatar: s.file({ minSize: 1, maxSize: 32, mime: "image/*" }),
    blob: s.blob({ minSize: 1 }),
    sig: s.uint8Array({ length: 4 }),
  }),
  { strictAot: true },
);

if (Payload.mode !== "aot") throw new Error("Expected AOT mode in browser bundle");

const good = {
  url: "https://example.com/ok",
  meta: { tags: ["a", 1, true, null] },
  raw: '{"count":3}',
  avatar: new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }),
  blob: new Blob(["hi"], { type: "text/plain" }),
  sig: new Uint8Array([1, 2, 3, 4]),
};
const dec = Payload.decode(good);
if (!dec.ok || dec.value.raw.count !== 3) throw new Error("Expected valid decode");

const bad = Payload.decode({
  ...good,
  url: "http://example.com\\\\@evil.com",
  meta: new Date(),
});
if (bad.ok) throw new Error("Expected invalid decode");
const flat = flattenIssues(bad.issues);
if (!flat.fieldErrors.url?.length || !flat.fieldErrors.meta?.length) {
  throw new Error("Expected url and meta fieldErrors");
}

const std = toStandardSchema(s.object({ n: s.int() }));
const stdRes = std["~standard"].validate({ n: 5 });
if ("issues" in stdRes || stdRes.value.n !== 5) throw new Error("Standard Schema failed");

const checkedAsync = asyncSchema(s.int({ min: 1 })).refine(async (n) => n % 2 === 0, "must be even");
const aOk = await checkedAsync.decode(4);
const aBad = await checkedAsync.decode(3);
if (!aOk.ok || aBad.ok) throw new Error("asyncSchema failed");

console.log("BROWSER_CSP_OK");
`,
      );

      const built = await Bun.build({
        entrypoints: [entry],
        outdir: dir,
        naming: "browser-app.bundle.mjs",
        target: "browser",
        format: "esm",
        plugins: [schemoraBunPlugin({ strictAot: true })],
      });
      expect(built.success, built.logs.map(String).join("\n")).toBe(true);

      const bundlePath = path.join(dir, "browser-app.bundle.mjs");
      const bundleCode = await fsp.readFile(bundlePath, "utf8");
      expect(bundleCode).not.toMatch(/from\s+["']node:/);
      expect(bundleCode).not.toContain("new Function");
      expect(bundleCode).not.toMatch(/\beval\s*\(/);

      // Run browser bundle under V8's strict CSP flag (hard-forbids eval & new Function at engine level)
      const cspRun = Bun.spawnSync(
        [nodeBin!, "--disallow-code-generation-from-strings", bundlePath],
        { cwd: dir },
      );
      expect(cspRun.exitCode, cspRun.stderr.toString() + cspRun.stdout.toString()).toBe(0);
      expect(cspRun.stdout.toString()).toContain("BROWSER_CSP_OK");

      // Execute dist/index.js inside a real Web Worker (global Worker API)
      const workerFile = path.join(dir, "worker-check.mjs");
      await fsp.writeFile(
        workerFile,
        `import { s } from ${JSON.stringify(path.resolve("dist/index.js"))};
self.onmessage = (event) => {
  const schema = s.object({
    url: s.url(),
    json: s.json(),
    bytes: s.uint8Array({ length: 3 }),
    file: s.file({ minSize: 1, mime: "text/plain" }),
  });
  const okRes = schema.decode({
    url: event.data.url,
    json: { ok: true },
    bytes: new Uint8Array([7, 8, 9]),
    file: new File(["abc"], "note.txt", { type: "text/plain" }),
  });
  const badUrl = schema.is({
    url: "http://example.com:99999",
    json: {},
    bytes: new Uint8Array([1, 2, 3]),
    file: new File(["a"], "a.txt", { type: "text/plain" }),
  });
  const badJson = s.json().is(new Date());
  self.postMessage({ ok: okRes.ok, badUrl, badJson });
};
`,
      );

      const workerHost = path.join(dir, "worker-host.mjs");
      await fsp.writeFile(
        workerHost,
        `const result = await new Promise((resolve, reject) => {
  const worker = new Worker(${JSON.stringify(workerFile)}, { type: "module" });
  const timer = setTimeout(() => {
    worker.terminate();
    reject(new Error("Web Worker timed out"));
  }, 5000);
  worker.onmessage = (ev) => {
    clearTimeout(timer);
    worker.terminate();
    resolve(ev.data);
  };
  worker.onerror = (err) => {
    clearTimeout(timer);
    worker.terminate();
    reject(new Error(err.message || "Web Worker error"));
  };
  worker.postMessage({ url: "https://worker.example/path" });
});
console.log(JSON.stringify(result));
`,
      );
      const workerProc = Bun.spawnSync([process.execPath, workerHost], { cwd: dir });
      expect(workerProc.exitCode, workerProc.stderr.toString()).toBe(0);
      expect(JSON.parse(workerProc.stdout.toString().trim())).toEqual({
        ok: true,
        badUrl: false,
        badJson: false,
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
