import type { Issue, IssueCode } from "../core/result.ts";
import { formatPath, formatIssueFallback } from "../core/result.ts";

export { formatPath };

export type IssueMessageFormatter = (issue: Issue) => string;
export type IssueFormatterMap = Readonly<Record<IssueCode, IssueMessageFormatter>>;
export type IssueFormatter =
  IssueMessageFormatter | { readonly [K in IssueCode]?: IssueMessageFormatter | undefined };

export function formatIssue(issue: Issue, formatter?: IssueFormatter): string {
  if (formatter == null) return formatIssueFallback(issue);
  if (typeof formatter === "function") return formatter(issue);
  if (issue.message !== undefined && issue.message.length > 0) return issue.message;
  const customFmt = Object.hasOwn(formatter, issue.code) ? formatter[issue.code] : undefined;
  return customFmt !== undefined ? customFmt(issue) : formatIssueFallback(issue);
}

export function formatIssues(issues: readonly Issue[], formatter?: IssueFormatter): string[] {
  return issues.map((iss) => {
    const msg = formatIssue(iss, formatter);
    const p = formatPath(iss.path);
    return p.length > 0 ? `${p} ${msg}` : msg;
  });
}

export function summarizeIssues(issues: readonly Issue[], formatter?: IssueFormatter): string {
  const lines = formatIssues(issues, formatter);
  if (lines.length === 0) return "";
  if (lines.length === 1) return lines[0]!;
  return lines.map((l) => `• ${l}`).join("\n");
}

export interface FlattenedIssues {
  readonly formErrors: string[];
  readonly fieldErrors: Record<string, string[]>;
}

export function flattenIssues(
  issues: readonly Issue[],
  formatter?: IssueFormatter,
): FlattenedIssues {
  const formErrors: string[] = [];
  const fieldErrors = Object.create(null) as Record<string, string[]>;
  for (const iss of issues) {
    const msg = formatIssue(iss, formatter);
    if (iss.path.length === 0) {
      formErrors.push(msg);
    } else {
      (fieldErrors[formatPath(iss.path)] ??= []).push(msg);
    }
  }
  return { formErrors, fieldErrors };
}

export interface IssueTree {
  readonly errors: string[];
  readonly properties?: Record<string, IssueTree>;
  readonly items?: Record<number, IssueTree>;
}

type MutableTree = {
  errors: string[];
  properties?: Record<string, MutableTree>;
  items?: Record<number, MutableTree>;
};

export function treeifyIssues(issues: readonly Issue[], formatter?: IssueFormatter): IssueTree {
  const root: MutableTree = { errors: [] };
  for (const issue of issues) {
    let cursor = root;
    for (const segment of issue.path) {
      if (typeof segment === "number") {
        cursor.items ??= Object.create(null) as Record<number, MutableTree>;
        cursor = cursor.items[segment] ??= { errors: [] };
      } else {
        cursor.properties ??= Object.create(null) as Record<string, MutableTree>;
        cursor = cursor.properties[segment] ??= { errors: [] };
      }
    }
    cursor.errors.push(formatIssue(issue, formatter));
  }
  return root;
}
