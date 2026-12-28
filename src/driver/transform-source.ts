import path from "node:path";
import { extractTopLevelDecls } from "./decl-scan.ts";
import { buildCompileReplacements, reportDiagnostic } from "./rewrite-compile.ts";
import { evaluateCompileSlices, type EvaluatedCompileSite } from "./slice-eval.ts";
import {
  detectCompileBindings,
  findCompileCalls,
  hasCandidateCompileCall,
  mayContainCompileCall,
  moduleFacts,
} from "./source-scan.ts";
import { generateSourceMap, type TextEdit } from "./sourcemap.ts";
import type { AotDiagnostic, InFileTransformOptions, InFileTransformResult } from "./types.ts";

export { hasCandidateCompileCall, mayContainCompileCall };
export type { InFileTransformOptions, InFileTransformResult };

/**
 * In-file zero-split AOT transformer:
 * Rewrites `s.compile(...)` calls into zero-eval AOT functions importing ONLY
 * `schemora/runtime` (and `schemora/internal/schema` for custom closure deps)
 * with accurate SourceMap v3 generation, tsconfig `paths` resolution, and transitive watch tracking.
 */
export async function transformInFileCompile(
  source: string,
  filePath: string,
  opts: InFileTransformOptions = {},
): Promise<InFileTransformResult | null> {
  if (!mayContainCompileCall(source)) return null;

  const absFile = path.resolve(filePath);
  const sourceDir = path.dirname(absFile);
  const { imports, writes } = moduleFacts(source);
  const bindings = detectCompileBindings(imports, sourceDir, opts.coreImport);
  const calls = findCompileCalls(source, bindings);
  if (calls.length === 0) return null;

  const diagnostics: AotDiagnostic[] = [];
  const watched = new Set<string>();
  const { decls, importEndOffset } = extractTopLevelDecls(source, imports, writes);

  let evaluatedResults: readonly EvaluatedCompileSite[];
  try {
    evaluatedResults = await evaluateCompileSlices(calls, decls, absFile, watched);
  } catch (err) {
    const msg = `Failed to evaluate schema expressions for AOT compilation (falling back to interpreter): ${err instanceof Error ? err.message : String(err)}`;
    reportDiagnostic(
      { level: opts.strictAot ? "error" : "warn", file: absFile, message: msg, cause: err },
      diagnostics,
      opts,
    );
    if (opts.strictAot) {
      throw new Error(`[schemora strictAot] ${absFile}: ${msg}`, { cause: err });
    }
    return null;
  }

  const built = buildCompileReplacements(
    source,
    filePath,
    absFile,
    calls,
    evaluatedResults,
    bindings,
    diagnostics,
    opts,
  );
  if (built === null) return null;

  const allEdits: TextEdit[] = [
    { start: importEndOffset, end: importEndOffset, code: built.preamble },
    ...built.replacements,
  ];

  // Apply all edits cleanly from back to front
  const sortedDesc = [...allEdits].sort((a, b) => b.start - a.start || b.end - a.end);
  let finalCode = source;
  for (const edit of sortedDesc) {
    finalCode = finalCode.slice(0, edit.start) + edit.code + finalCode.slice(edit.end);
  }

  const map = generateSourceMap(source, allEdits, filePath);

  return {
    code: finalCode,
    map,
    compiledCount: built.replacements.length,
    watchedFiles: [...watched],
    diagnostics,
  };
}
