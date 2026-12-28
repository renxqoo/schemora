import type { IRNode, StringPattern } from "../../ir/ast.ts";

export type SchemaCompileErrorCode = "unsatisfiable" | "redos_risk" | "unguarded_recursion";

export class SchemaCompileError extends Error {
  readonly path: string;
  readonly code: SchemaCompileErrorCode;

  constructor(message: string, path: string, code: SchemaCompileErrorCode = "unsatisfiable") {
    super(path.length > 0 ? `[${path}] ${message}` : message);
    this.name = "SchemaCompileError";
    this.path = path;
    this.code = code;
  }
}

export interface CompileWarning {
  readonly path: string;
  readonly code: "potential_redos" | "dead_union_branch";
  readonly message: string;
}

export interface AnalyzeOptions {
  readonly rejectReDoS?: boolean;
}

export interface DepEntry {
  readonly id: string;
  readonly value: unknown;
}

export interface AnalyzedSchema {
  readonly root: IRNode;
  readonly lazyDefs: ReadonlyMap<string, IRNode>;
  readonly lazyFnIds: ReadonlyMap<string, string>;
  readonly regexps: readonly StringPattern[];
  readonly regexpIndex: ReadonlyMap<string, number>;
  readonly deps: readonly DepEntry[];
  readonly depIndex: ReadonlyMap<unknown, number>;
  readonly isPureIdentity: boolean;
  readonly isEncodable: boolean;
  readonly warnings: readonly CompileWarning[];
}
