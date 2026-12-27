import {
  s,
  flattenIssues,
  formatIssue,
  fromJsonSchema,
  type StandardSchemaV1,
  type InferIn,
  type InferOut,
  type IsEncodable,
} from "schemora";
import { asyncSchema } from "schemora/async";
const raw: StandardSchemaV1<string> = s.string();
const trimmed = s.literal(" a ").trim();
const upper = s.enum(["x", "y"]).toUpperCase();
const lower = s.string().brand("tag").toLowerCase();
if (
  trimmed.parse(" a ") !== "a" ||
  upper.parse("y") !== "Y" ||
  lower.parse("Z") !== "z" ||
  (await raw["~standard"].validate("ok")).issues
)
  throw Error("string methods");
const App = s.object({
  label: s.string().trim(),
  id: s.codec.intString().default(0),
  pick: s.enum(["a", "b"]).optional(),
});
const wire: InferIn<typeof App> = { label: "  yes " };
const out: InferOut<typeof App> = App.parse(wire);
const id: number = out.id;
const cleaned = App.omit(["label"]);
cleaned.encode({ id });
App.pick(["id"]).encode({ id });
App.merge(s.object({ label: s.string() })).encode({ label: "ok", id });
App.extend({ label: s.int() }).encode({ label: 5, id });
const data = s.compile(App, { methods: ["decode"] });
const input: InferIn<typeof data> = wire;
const answer: InferOut<typeof data> = out;
const pending = asyncSchema(data).transform(s.int(), (r) => Promise.resolve(r.label.length));
const asyncAdapter: StandardSchemaV1<InferIn<typeof App>, number> = pending;
if ((await asyncAdapter["~standard"].validate(input)).issues) throw Error("async adapter");
const length: InferOut<typeof pending> = await pending.parse(input);
const sparse = s.record(s.enum(["x", "y"]), s.int());
const maybe: number | undefined = sparse.parse({ x: 1 }).y;
const offset = s.codec({
  name: "offset",
  wire: s.codec.intString(),
  domain: s.codec.intString(),
  decode: (n) => String(n + 2),
  encode: (text) => Number(text) - 2,
});
const encoded = offset.encode(offset.parse("5"));
const imported = fromJsonSchema({ type: "integer" });
if (
  !imported.is(5) ||
  !imported.encode(5).ok ||
  length !== 3 ||
  answer.id !== 0 ||
  maybe !== undefined ||
  !encoded.ok ||
  encoded.value !== "5"
)
  throw Error("wrong runtime value");
const std = s.compile(cleaned, { jsonSchema: true });
std["~standard"].jsonSchema.input({ target: "draft-2020-12" });
export function invalidPrograms() {
  // @ts-expect-error a number cannot be trimmed
  s.int().trim();
  // @ts-expect-error a nullable string needs narrowing
  s.string().nullable().toUpperCase();
  // @ts-expect-error one-way transform
  App.encode(out);
  // @ts-expect-error transform without output schema
  s.string().transform((x: string) => x.length);
  // @ts-expect-error field required on output
  const _invalid: InferOut<typeof App> = { label: "ok" };
  // @ts-expect-error cannot merge a scalar
  App.merge(s.int());
  // @ts-expect-error finite record keys can be missing
  sparse.parse({ x: 1 }).y.toFixed();
  // @ts-expect-error never accept a wire string as an encoded domain number
  cleaned.encode({ id: "4" });
  // @ts-expect-error no promise as synchronous schema
  s.array(pending);
  // @ts-expect-error wrong converter output
  s.string().transform(s.int(), (x) => x);
  s.codec({
    name: "bad",
    wire: s.string(),
    domain: s.codec.intString(),
    // @ts-expect-error wrong codec boundary
    decode: (v) => Number(v),
    encode: (text) => text,
  });
  s.codec({
    // @ts-expect-error builtins are private
    builtin: "intString",
    name: "bad",
    wire: s.string(),
    domain: s.int(),
    decode: Number,
    encode: String,
  });
  // @ts-expect-error selected decode excludes parse
  void data.parse;
  // @ts-expect-error built-in locale strings are removed
  flattenIssues([], "zh-CN");
  // @ts-expect-error built-in locale strings are removed
  formatIssue({ path: [], code: "custom" }, "en");
}
if (
  formatIssue(
    { path: ["a"], code: "missing_key" },
    { missing_key: () => "missing", too_small: undefined },
  ) !== "missing" ||
  formatIssue({ path: ["a"], code: "missing_key" }, (issue) => issue.code) !== "missing_key" ||
  flattenIssues([]).formErrors.length !== 0
)
  throw Error("error formatting");

const check = s.compile(s.codec.intString(), { methods: ["is"] });
const executable: boolean = check.mode === "ref" || check.mode === "aot";
const canEncode: IsEncodable<typeof check> = true;
const numeric: InferOut<typeof check> = 1;
const decimal: InferIn<typeof check> = "1";
if (!executable || !canEncode || !check.is(numeric) || check.is(decimal))
  throw Error("guard inference");
export function dynamicSelections(flag: boolean) {
  const plan = s.compile(s.int(), { methods: [flag ? "is" : "decode"] });
  // @ts-expect-error selection may not provide a decoder
  plan.decode(2);
  // @ts-expect-error selection may not provide a guard
  plan.is(2);
  const a = s
    .object({ a: s.int(), b: s.string() })
    .pick([flag ? "a" : "b"])
    .parse({ a: 1, b: "x" });
  // @ts-expect-error only one key was selected
  a.a.toFixed();
  const b = s.object({ a: s.string().trim(), b: s.string().trim() }).omit([flag ? "a" : "b"]);
  // @ts-expect-error a one-way field is always left
  b.encode({});
}

const patch = s
  .object({
    count: s.int().default(1).optional().default(2).readonly(),
    text: s.string().default("a").trim(),
    maybe: s.int().undefinable().default(3),
  })
  .partial();
const change: InferIn<typeof patch> = { maybe: undefined };
if (!patch.decode(change).ok) throw Error("partial lost explicit undefined");

const upload = s.object({
  file: s.file({ minSize: 1, maxSize: 1024, mime: ["image/png", "image/*"] }),
  blob: s.blob({ maxSize: 1024 }),
  bytes: s.uint8Array({ length: 4 }),
});
const uploadOut: { file: File; blob: Blob; bytes: Uint8Array } = upload.parse({
  file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
  blob: new Blob(["ok"]),
  bytes: new Uint8Array([1, 2, 3, 4]),
});
if (uploadOut.bytes.byteLength !== 4) throw Error("upload parse");
export function invalidPatches() {
  // @ts-expect-error removing count's defaults restores the integer wire type
  const _bad: InferIn<typeof patch> = { count: undefined };
  // @ts-expect-error transforms retain their input type when the default is removed
  const _badText: InferIn<typeof patch> = { text: undefined };
}
