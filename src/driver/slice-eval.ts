import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompileSchemaOptions } from "../ir/compile-methods.ts";
import type { TopDecl } from "./decl-scan.ts";
import { collectIdentifiers } from "./lexer.ts";
import { loadFreshSchemaModule } from "./module-loader.ts";
import type { CompileCallSite, ModuleImport } from "./source-scan.ts";
import {
  loadTsConfigPathsSync,
  resolveImportSpecifierSync,
  type TsConfigPaths,
} from "./tsconfig-paths.ts";
import { isTsFilePath } from "./types.ts";

export interface EvaluatedCompileSite {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly opts?: CompileSchemaOptions;
  readonly error?: string;
}

function rewriteImportStatement(
  imp: ModuleImport,
  sourceDir: string,
  tsPaths: TsConfigPaths | null,
  watched: Set<string>,
): string {
  const rewrittenSpec = resolveImportSpecifierSync(imp.spec, sourceDir, tsPaths, watched);
  return (
    imp.full.slice(0, imp.specStartRel) +
    JSON.stringify(rewrittenSpec) +
    imp.full.slice(imp.specEndRel)
  );
}

function selectNeededDecls(
  calls: readonly CompileCallSite[],
  decls: ReadonlyMap<string, TopDecl>,
): Set<TopDecl> {
  const neededDecls = new Set<TopDecl>();
  const visitedNames = new Set<string>();
  const queue: string[] = [];

  for (const call of calls) {
    if (!call.moduleScope) continue;
    const expr =
      call.optsArgText !== undefined
        ? `${call.schemaArgText}\n${call.optsArgText}`
        : call.schemaArgText;
    for (const id of collectIdentifiers(expr)) {
      if (!visitedNames.has(id)) {
        visitedNames.add(id);
        queue.push(id);
      }
    }
  }

  while (queue.length > 0) {
    const id = queue.shift()!;
    const decl = decls.get(id);
    if (decl === undefined || neededDecls.has(decl)) continue;
    neededDecls.add(decl);
    if (!decl.isImport) {
      for (const ref of collectIdentifiers(decl.code)) {
        if (!visitedNames.has(ref)) {
          visitedNames.add(ref);
          queue.push(ref);
        }
      }
    }
  }

  return neededDecls;
}

/**
 * Slices only the top-level imports and declarations transitively referenced by
 * module-scope `s.compile(...)` calls and evaluates them inside an ephemeral temp
 * directory outside `sourceDir` (never polluting user source directories).
 */
export async function evaluateCompileSlices(
  calls: readonly CompileCallSite[],
  decls: ReadonlyMap<string, TopDecl>,
  absFile: string,
  watched: Set<string>,
): Promise<readonly EvaluatedCompileSite[]> {
  const sourceDir = path.dirname(absFile);
  const tsPaths = loadTsConfigPathsSync(sourceDir, watched);
  const neededDecls = selectNeededDecls(calls, decls);

  // Preserve original source order and deduplicate shared import/destructuring decls.
  const orderedUniqueDecls = [...new Set(decls.values())].filter((d) => neededDecls.has(d));

  const importStmts: string[] = [];
  const localStmts: string[] = [];
  for (const decl of orderedUniqueDecls) {
    if (decl.isImport && decl.importInfo !== undefined) {
      importStmts.push(rewriteImportStatement(decl.importInfo, sourceDir, tsPaths, watched));
    } else if (!decl.isImport) {
      localStmts.push(decl.code);
    }
  }

  const evalLines: string[] = [
    ...importStmts,
    ...localStmts,
    "export const __schemora_results = [",
    ...calls.map((c) =>
      !c.moduleScope
        ? '  {ok:false, error:"dynamic runtime scope"},'
        : `  (() => { try { return { ok: true, value: (${c.schemaArgText}\n), opts: (${c.optsArgText ?? "undefined"}\n) }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; } })(),`,
    ),
    "];",
  ];

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-eval-"));
  const ext = isTsFilePath(absFile) ? ".mts" : ".mjs";
  const tmpFile = path.join(tmpDir, `eval-${crypto.randomBytes(6).toString("hex")}${ext}`);

  try {
    await fs.writeFile(tmpFile, evalLines.join("\n"), "utf8");
    const mod = (await loadFreshSchemaModule(tmpFile, watched, {
      anchorDir: sourceDir,
      excludeDir: tmpDir,
    })) as { __schemora_results?: EvaluatedCompileSite[] };
    return mod.__schemora_results ?? [];
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
