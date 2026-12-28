export type PathSegment = string | number;

export type IssueCode =
  | "invalid_type"
  | "invalid_literal"
  | "invalid_enum"
  | "too_small"
  | "too_big"
  | "invalid_string"
  | "invalid_number"
  | "not_multiple_of"
  | "not_unique"
  | "unrecognized_key"
  | "missing_key"
  | "invalid_union"
  | "custom"
  | "not_encodable";

export interface Issue {
  readonly path: readonly PathSegment[];
  readonly code: IssueCode;
  readonly expected?: string;
  readonly received?: string;
  readonly message?: string;
}

export type OkResult<T> = { readonly ok: true; readonly value: T };
export type ErrResult = { readonly ok: false; readonly issues: readonly Issue[] };
export type Result<T> = OkResult<T> | ErrResult;

const IDENT_SEGMENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const STRING_PREDICATE_RE = /^(startsWith|endsWith|includes)\((.*)\)$/;

export function formatPath(path: readonly PathSegment[]): string {
  let out = "";
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else if (IDENT_SEGMENT_RE.test(seg)) {
      out += out.length === 0 ? seg : `.${seg}`;
    } else {
      out += `[${JSON.stringify(seg)}]`;
    }
  }
  return out;
}

function bound(i: Issue): string {
  const [op, n, unit] = i.expected?.split(" ") ?? [];
  if (!n) return "must be " + (i.expected ?? "within range");
  const label =
    op === ">="
      ? "at least"
      : op === "<="
        ? "at most"
        : op === ">"
          ? "greater than"
          : op === "<"
            ? "less than"
            : "exactly";
  return `must ${unit ? "contain" : "be"} ${label} ${n}${unit ? " " + (n === "1" ? unit.slice(0, -1) : unit) : ""}`;
}

function englishFormat(expected = ""): string {
  if (expected.startsWith("/")) return "has an invalid format";
  if (expected === "email") return "must be a valid email address";
  if (expected === "integer") return "must be an integer";
  const match = STRING_PREDICATE_RE.exec(expected);
  if (match)
    return `must ${match[1] === "startsWith" ? "start with" : match[1] === "endsWith" ? "end with" : "include"} ${match[2]}`;
  return "must be a valid " + (expected || "value");
}

const DEFAULT_MESSAGES: Readonly<Record<IssueCode, (issue: Issue) => string>> = {
  invalid_type: (i) =>
    `must be ${i.expected ?? "a valid type"} (received ${i.received ?? "an invalid value"})`,
  invalid_literal: (i) => `must equal ${i.expected ?? "the required value"}`,
  invalid_enum: (i) => `must be one of ${i.expected ?? "the allowed values"}`,
  too_small: bound,
  too_big: bound,
  invalid_string: (i) => englishFormat(i.expected),
  invalid_number: (i) =>
    i.expected === "safe_integer"
      ? "must be a safe integer"
      : i.expected === "finite"
        ? "must be finite"
        : "must be an integer",
  not_multiple_of: (i) => `must be a ${i.expected ?? "multiple"}`,
  not_unique: () => "must contain unique items",
  unrecognized_key: () => "is not allowed",
  missing_key: () => "is required",
  invalid_union: () => "does not match any allowed option",
  custom: ({ message, expected: e }) =>
    message ??
    (e === "coerceInt" || e === "coerceBigInt"
      ? "must be an integer"
      : e === "coerceNumber"
        ? "must be a number"
        : e === "coerceDate"
          ? "must be a valid date"
          : e === "coerceString"
            ? "must be text"
            : e === "coerceBoolean" || e === "stringBool"
              ? "must be a boolean"
              : e === "jsonString"
                ? "must be valid JSON"
                : e?.startsWith("mime:")
                  ? "must have MIME type " + e.slice(5).trim()
                  : "is invalid"),
  not_encodable: (i) => i.message ?? "cannot be encoded",
};

export function formatIssueFallback(issue: Issue): string {
  if (issue.message !== undefined && issue.message.length > 0) return issue.message;
  return Object.hasOwn(DEFAULT_MESSAGES, issue.code)
    ? DEFAULT_MESSAGES[issue.code](issue)
    : String(issue.code);
}

export class ValidationError extends Error {
  readonly issues: readonly Issue[];

  constructor(issues: readonly Issue[]) {
    super(
      issues
        .map((iss) => {
          const p = iss.path.length > 0 ? `${formatPath(iss.path)} ` : "";
          return `${p}${formatIssueFallback(iss)}`;
        })
        .join("\n"),
    );
    this.name = "ValidationError";
    this.issues = issues;
  }
}
