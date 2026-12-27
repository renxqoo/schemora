import type { Issue, IssueCode } from "../ref/result.ts";

export type Locale = "en" | "zh-CN";
export type IssueMessageFormatter = (issue: Issue) => string;
export type LocaleCatalog = Readonly<Record<IssueCode, IssueMessageFormatter>>;

import { formatPath, EN_LOCALE, formatIssueFallback } from "../ref/result.ts";
export { formatPath, EN_LOCALE };

function zhBound(i: Issue): string {
  const [op, n, unit] = i.expected?.split(" ") ?? [];
  if (!n) return "超出允许范围";
  if (unit) {
    const label = op === ">=" ? "至少需要" : op === "<=" ? "最多允许" : "需要";
    return `${label} ${n} ${unit === "keys" ? "个字段" : unit === "characters" ? "个字符" : "项"}`;
  }
  return `${op === ">=" ? "不能小于" : op === "<=" ? "不能大于" : op === ">" ? "必须大于" : op === "<" ? "必须小于" : "必须等于"} ${n}`;
}
const names: Record<string, string> = {
  string: "文本",
  number: "数字",
  integer: "整数",
  safe_integer: "安全整数",
  finite: "有限数值",
  bigint: "大整数",
  boolean: "布尔值",
  object: "对象",
  array: "数组",
  Date: "日期",
  email: "有效的邮箱地址",
  url: "有效的网址",
  uuid: "有效的 UUID",
  "iso-date": "有效的日期（年-月-日）",
  "iso-datetime": "带时区的日期时间",
  "iso-time": "带时区的时间",
  coerceNumber: "数字",
  coerceInt: "整数",
  coerceBigInt: "整数",
  coerceDate: "日期",
  coerceBoolean: "布尔值",
  coerceString: "文本",
  stringBool: "布尔值",
  jsonString: "有效的 JSON",
};
function zhInput(i: Issue) {
  const e = i.expected;
  if (e && Object.hasOwn(names, e)) return "请输入" + names[e];
  const match = /^(startsWith|endsWith|includes)\((.*)\)$/.exec(e ?? "");
  if (match)
    return match[1] === "includes"
      ? `必须包含 ${match[2]}`
      : `必须以 ${match[2]} ${match[1] === "startsWith" ? "开头" : "结尾"}`;
  return i.code === "invalid_string" ? "格式不正确" : "请检查输入的值";
}
export const ZH_CN_LOCALE: LocaleCatalog = {
  invalid_type: zhInput,
  invalid_literal: (i) => `必须等于 ${i.expected ?? "指定值"}`,
  invalid_enum: (i) => `请选择以下值之一：${i.expected ?? ""}`,
  too_small: zhBound,
  too_big: zhBound,
  invalid_string: zhInput,
  invalid_number: zhInput,
  not_multiple_of: (i) => `必须是 ${i.expected?.replace(/^multiple of /, "") ?? "指定值"} 的倍数`,
  not_unique: () => "不能有重复项",
  unrecognized_key: () => "不允许填写这个字段",
  missing_key: () => "此项必填",
  invalid_union: () => "请选择有效的选项",
  custom: zhInput,
  not_encodable: () => "无法转换为传输格式",
};

export function formatIssue(issue: Issue, locale: Locale | Partial<LocaleCatalog> = "en"): string {
  if (locale === "en") return formatIssueFallback(issue);
  if (typeof locale === "string") {
    if (issue.message !== undefined && issue.message.length > 0) {
      return issue.message;
    }
    const catalog = ZH_CN_LOCALE;
    const fmt = catalog[issue.code];
    return fmt !== undefined ? fmt(issue) : issue.code;
  }
  const customFmt = locale[issue.code];
  if (customFmt !== undefined) return customFmt(issue);
  return formatIssueFallback(issue);
}

export function formatIssues(
  issues: readonly Issue[],
  locale: Locale | Partial<LocaleCatalog> = "en",
): string[] {
  return issues.map((iss) => {
    const msg = formatIssue(iss, locale);
    const p = formatPath(iss.path);
    return p.length > 0 ? `${p} ${msg}` : msg;
  });
}

export function summarizeIssues(
  issues: readonly Issue[],
  locale: Locale | Partial<LocaleCatalog> = "en",
): string {
  const lines = formatIssues(issues, locale);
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
  locale: Locale | Partial<LocaleCatalog> = "en",
): FlattenedIssues {
  const formErrors: string[] = [];
  const fieldErrors = Object.create(null) as Record<string, string[]>;
  for (const iss of issues) {
    const msg = formatIssue(iss, locale);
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
export function treeifyIssues(
  issues: readonly Issue[],
  locale: Locale | Partial<LocaleCatalog> = "en",
): IssueTree {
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
    cursor.errors.push(formatIssue(issue, locale));
  }
  return root;
}
