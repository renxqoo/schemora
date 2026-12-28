import fs from "node:fs/promises";
import path from "node:path";

const ENTRYPOINTS = [
  "src/index.ts",
  "src/schema/index.ts",
  "src/runtime/index.ts",
  "src/ref/index.ts",
  "src/async/index.ts",
  "src/errors/index.ts",
  "src/audit/index.ts",
  "src/json-schema/index.ts",
  "src/standard/index.ts",
  "src/compiler/index.ts",
  "src/driver/bun-plugin.ts",
  "src/driver/unplugin.ts",
  "src/driver/worker.ts",
  "src/cli.ts",
];

const DIST_DIR = path.resolve("dist");

async function walkFiles(dir: string, suffix: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...(await walkFiles(full, suffix)));
    } else if (e.isFile() && e.name.endsWith(suffix)) {
      files.push(full);
    }
  }
  return files;
}

async function main(): Promise<void> {
  await fs.rm(DIST_DIR, { recursive: true, force: true });

  const result = await Bun.build({
    entrypoints: ENTRYPOINTS,
    root: "src",
    outdir: DIST_DIR,
    target: "node",
    format: "esm",
    splitting: true,
    sourcemap: "linked",
    external: ["bun"],
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  // Ensure CLI has executable permissions
  const cliPath = path.join(DIST_DIR, "cli.js");
  await fs.chmod(cliPath, 0o755);

  // Emit strict TypeScript declaration files (.d.ts)
  const tscProc = Bun.spawnSync(["./node_modules/.bin/tsc", "-p", "tsconfig.build.json"], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (tscProc.exitCode !== 0) {
    console.error(`tsc declaration emit failed with code ${tscProc.exitCode}`);
    process.exit(tscProc.exitCode);
  }

  // Rewrite relative .ts/.mts/.cts specifiers in emitted .d.ts files to .js/.mjs/.cjs
  // so TypeScript 5.x consumers under NodeNext / Node16 / Bundler resolve declarations cleanly.
  const dtsFiles = await walkFiles(DIST_DIR, ".d.ts");
  const violations: string[] = [];
  const relativeTsImportRe = /(from\s+|import\s*\()(["']\.\.?\/[^"']*?)\.([cm]?)ts(["'])/g;
  const residualTsImportRe = /(?:from\s+|import\s*\()\s*["']\.\.?\/[^"']*?\.[cm]?ts["']/;
  for (const file of dtsFiles) {
    const original = await fs.readFile(file, "utf8");
    const rewritten = original.replace(relativeTsImportRe, "$1$2.$3js$4");
    if (rewritten !== original) {
      await fs.writeFile(file, rewritten, "utf8");
    }
    if (residualTsImportRe.test(rewritten)) {
      violations.push(`residual .ts specifier in ${path.relative(process.cwd(), file)}`);
    }
  }

  // Zero-eval, zero-new-Function & browser-safe root audit across ALL emitted JS files
  const jsFiles = await walkFiles(DIST_DIR, ".js");
  for (const file of jsFiles) {
    const content = await fs.readFile(file, "utf8");
    if (/\bnew\s+Function\b/.test(content) || /\beval\s*\(/.test(content)) {
      violations.push(`eval/new Function in ${path.relative(process.cwd(), file)}`);
    }
  }

  // A split entry may be a one-line re-export. Follow its actual emitted
  // imports before claiming a browser-safe or interpreter-free package.
  const scanner = new Bun.Transpiler({ loader: "js" });
  const browserSafeEntries = [
    "index.js",
    "schema/index.js",
    "runtime/index.js",
    "errors/index.js",
    "async/index.js",
    "standard/index.js",
    "json-schema/index.js",
    "ref/index.js",
    "audit/index.js",
    "compiler/index.js",
  ];
  const interpreterFreeEntries = new Set([
    "schema/index.js",
    "runtime/index.js",
    "errors/index.js",
    "async/index.js",
    "audit/index.js",
    "compiler/index.js",
  ]);
  const validatorFreeEntries = new Set(["schema/index.js", "audit/index.js"]);
  for (const entry of browserSafeEntries) {
    const pending = new Set([path.join(DIST_DIR, entry)]);
    for (const file of pending) {
      const content = await fs.readFile(file, "utf8");
      const label = path.relative(DIST_DIR, file);
      if (interpreterFreeEntries.has(entry) && /\b(?:refDecode|refIs|refIsNode)\b/.test(content)) {
        violations.push(`interpreter leaked into ${entry} via ${label}`);
      }
      if (
        validatorFreeEntries.has(entry) &&
        /\b(?:validateIsoDateTime|validateIpv6|checkMultipleOf|matchTemplate|matchesMime|validateHttpUrl)\b/.test(
          content,
        )
      ) {
        violations.push(`validator leaked into ${entry} via ${label}`);
      }
      for (const { path: spec } of scanner.scanImports(content)) {
        if (spec.startsWith("node:")) violations.push(`${spec} imported by ${entry} via ${label}`);
        if (spec.startsWith(".")) pending.add(path.resolve(path.dirname(file), spec));
      }
    }
  }

  if (violations.length > 0) {
    console.error(`CSP/AOT/Browser audit failed:\n  - ${violations.join("\n  - ")}`);
    process.exit(1);
  }

  console.log(
    `Built ${result.outputs.length} bundle outputs + ${dtsFiles.length} .d.ts declarations into dist/ (${jsFiles.length} JS files audited: 0 eval / 0 new Function / browser-safe root / clean .js d.ts imports).`,
  );
}

await main();
