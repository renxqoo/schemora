import type { ExtraKeysMode, SchemaMeta } from "./ast.ts";
import type { BuiltinFormat } from "./format-patterns.ts";

export type { ExtraKeysMode, SchemaMeta };

export type StringFormat = BuiltinFormat;

export interface StringOptions {
  readonly min?: number;
  readonly max?: number;
  readonly length?: number;
  readonly pattern?: RegExp;
  readonly format?: StringFormat;
  readonly startsWith?: string;
  readonly endsWith?: string;
  readonly includes?: string;
  readonly message?: string;
}

export interface NumberOptions {
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly int?: boolean;
  readonly safeInt?: boolean;
  readonly finite?: boolean;
  readonly multipleOf?: number;
  readonly message?: string;
}

export interface BigIntOptions {
  readonly min?: bigint;
  readonly max?: bigint;
  readonly message?: string;
}

export interface ArrayOptions {
  readonly min?: number;
  readonly max?: number;
  readonly length?: number;
  readonly unique?: boolean;
  readonly message?: string;
}

export interface CollectionOptions {
  readonly min?: number;
  readonly max?: number;
  readonly message?: string;
}

export interface ObjectOptions {
  readonly extraKeys?: ExtraKeysMode;
  readonly minProps?: number;
  readonly maxProps?: number;
  readonly message?: string;
}

export interface RecordOptions {
  readonly minProps?: number;
  readonly maxProps?: number;
  readonly message?: string;
}

export interface DateOptions {
  readonly min?: Date;
  readonly max?: Date;
  readonly message?: string;
}

export interface BlobOptions {
  readonly minSize?: number;
  readonly maxSize?: number;
  readonly mime?: string | readonly string[];
  readonly message?: string;
}

export type FileOptions = BlobOptions;

export interface BinaryOptions {
  readonly min?: number;
  readonly max?: number;
  readonly length?: number;
  readonly message?: string;
}

export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface RefineOptions {
  readonly id?: string;
  readonly message?: string;
  readonly path?: readonly (string | number)[];
}
