import { runInNewContext } from "node:vm";
import { analyzeSchema } from "../../src/compiler/index.ts";
import { diffSchemas } from "../../src/audit/index.ts";
import { expect, test } from "bun:test";
import {
  s,
  fromJsonSchema,
  toJsonSchema,
  UnsupportedJsonSchemaError,
  type AnySchema,
} from "../../src/index.ts";
import {
  verifyIdentity as verify,
  type IdentityCase as Case,
  type IdentityMatrix as Matrix,
} from "./property-support.ts";

test("email quoted strings accept exactly printable SMTP text and quoted pairs", async () => {
  const cases: Case[] = [];
  for (let n = 0; n <= 128; n++) {
    const c = String.fromCharCode(n);
    const printable = n >= 32 && n <= 126;
    cases.push(
      [`"a${c}"@example.net`, printable && c !== '"' && c !== "\\"],
      [`"a\\${c}b"@io`, printable],
    );
  }
  for (const v of ["", "a..b", "foo@bar", " "]) cases.push([`"${v}"@io`, true], [v + "@io", false]);
  await verify({
    Direct: { schema: s.email(), cases },
    Imported: { schema: fromJsonSchema({ format: "email" }, { validateFormats: true }), cases },
  });
});

test("email literals use IP validation and single-label hosts retain label and total length limits", async () => {
  const cases: Case[] = [];
  for (const local of ["a", "x.y", '"a@b"']) {
    for (const n of [0, 1, 62, 63, 64, 65])
      cases.push([local + "@" + "a".repeat(n), n > 0 && n <= 63]);
    for (const n of [0, 1, 127, 254, 255, 256, 300]) {
      cases.push([`${local}@[127.0.0.${n}]`, n <= 255]);
      for (const prefix of ["IPv6", "iPv6", "ipv6"]) {
        cases.push([`${local}@[${prefix}:::ffff:192.0.2.${n}]`, n <= 255]);
      }
    }
    for (const bad of [
      "[1.2.3]",
      "[1.2.3.4.5]",
      "[IPv6:1::2::3]",
      "[::1]",
      "[IPv6:127.0.0.1]",
      "a..b",
      "-label",
      "a-",
      "a_",
    ]) {
      cases.push([local + "@" + bad, false]);
    }
  }
  const domain = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(60)].join(".");
  for (const n of [1, 2, 3])
    cases.push(["x".repeat(n) + "@" + domain, n + 1 + domain.length <= 254]);
  await verify({ Mail: { schema: s.email(), cases } });
});

test("unions whose alternatives all reject keep their union diagnostics at any depth", async () => {
  const cases: Case[] = [null, true, {}, [], 1, "x"].map((x) => [x, false]);
  await verify({
    Empty: { schema: fromJsonSchema({ enum: [] }), cases },
    None: { schema: s.union([s.never(), s.never()]), cases },
    Nested: {
      schema: s.object({ x: s.union([s.never(), s.never()]) }),
      cases: cases.map(([x]) => [{ x }, false]),
    },
  });
});

test("legacy bound flags and numeric bounds agree on both sides of each threshold", async () => {
  const matrix: Matrix = {};
  for (const [i, limit] of [-1.5, 0, 1.25].entries())
    for (const side of ["Minimum", "Maximum"])
      for (const strict of [true, false]) {
        const k = side.toLowerCase(),
          ex = "exclusive" + side;
        const cases: Case[] = [-1, 0, 1].map((delta) => [
          limit + delta,
          delta === 0 ? !strict : side === "Minimum" ? delta > 0 : delta < 0,
        ]);
        cases.push([String(limit), true], [null, true]);
        matrix[side + i + strict] = { schema: fromJsonSchema({ [k]: limit, [ex]: strict }), cases };
        matrix["Modern" + side + i + strict] = {
          schema: fromJsonSchema({ [strict ? ex : k]: limit }),
          cases,
        };
      }
  await verify(matrix);
});

test("property dependencies use own keys including null, escaped names and simultaneous schemas", async () => {
  const matrix: Matrix = {};
  for (const [i, trigger] of ["", "p", "__proto__", "a/b", "~x", "constructor"].entries()) {
    const dependent = "other";
    const required = { [trigger]: [dependent] };
    const predicate = { [trigger]: { properties: { [dependent]: { type: "number" } } } };
    const cases: Case[] = [];
    for (const present of [true, false])
      for (const value of [undefined, null, 1, "a"]) {
        const data = {
          ...(present ? { [trigger]: null } : {}),
          ...(value === undefined ? {} : { [dependent]: value }),
        };
        cases.push([data, !present || typeof value === "number"]);
      }
    for (const [j, raw] of [
      { dependencies: required, dependentSchemas: predicate },
      { dependencies: predicate, dependentRequired: required },
      { dependentRequired: required, dependentSchemas: predicate },
    ].entries()) {
      matrix["Dep" + i + j] = { schema: fromJsonSchema(raw), cases };
    }
  }
  await verify(matrix);
});

test("tuple constraints keep the prefix, tail and contains assertions independent", async () => {
  const matrix: Matrix = {};
  const prefix = [true, { type: "number" }];
  for (const [i, tail] of [false, true, { type: "boolean" }].entries()) {
    const cases: Case[] = [];
    for (const a of ["admin", "guest"])
      for (const b of [0, "x"])
        for (const rest of [[], [true], ["admin"], [1]]) {
          const arr = [a, b, ...rest];
          cases.push([
            arr,
            arr.includes("admin") &&
              typeof b === "number" &&
              (tail === true ||
                rest.length === 0 ||
                (tail !== false && typeof rest[0] === "boolean")),
          ]);
        }
    cases.push([[], false], [["admin"], true]);
    for (const [j, raw] of [
      { items: prefix, additionalItems: tail },
      { prefixItems: prefix, items: tail },
    ].entries()) {
      matrix["Tuple" + i + j] = {
        schema: fromJsonSchema({ ...raw, contains: { const: "admin" } }),
        cases,
      };
    }
  }
  matrix.Ignore = {
    schema: fromJsonSchema({ items: { type: "integer" }, additionalItems: false }),
    cases: [
      [[1, 2], true],
      [[1, "bad"], false],
    ],
  };
  await verify(matrix);
});

test("external refs isolate roots, relative references, escaped fragments and cyclic resources", async () => {
  const matrix: Matrix = {};
  for (const [i, segment] of ["x", "~name", "a/b", "a b", "%value", "__proto__"].entries()) {
    const pointer = encodeURIComponent(segment.replace(/~/g, "~0").replace(/\//g, "~1"));
    const externalSchemas = {
      "https://example.org/lib/entry": { $ref: `./types#/$defs/${pointer}` },
      "https://example.org/lib/types": {
        $defs: { [segment]: { anyOf: [{ type: "null" }, { $ref: "#" }] } },
        type: "integer",
      },
    };
    const schema = fromJsonSchema(
      { $id: "https://example.org/app", type: "object", properties: { a: { $ref: "lib/entry" } } },
      { externalSchemas },
    );
    matrix["Link" + i] = {
      schema,
      cases: [
        [{}, true],
        [{ a: 1 }, true],
        [{ a: null }, true],
        [{ a: 1.5 }, false],
        [{ a: {} }, false],
      ],
    };
  }
  const externalSchemas = {
    "https://example.org/a": { type: "object", properties: { child: { $ref: "b" } } },
    "https://example.org/b": {
      type: "object",
      properties: { n: { type: "integer" }, next: { $ref: "a" } },
      required: ["n"],
    },
  };
  const tree = fromJsonSchema({ $ref: "https://example.org/a" }, { externalSchemas });
  const cases: Case[] = [];
  for (const depth of [1, 2, 4])
    for (const ok of [true, false]) {
      let data: unknown = { child: { n: ok ? 1 : "wrong" } };
      for (let i = 1; i < depth; i++) data = { child: { n: i, next: data } };
      cases.push([data, ok]);
    }
  matrix.Tree = { schema: tree, cases };
  matrix.Nested = {
    schema: fromJsonSchema({
      $id: "https://example.org/index",
      $defs: { inner: { $id: "child", type: "integer" } },
      $ref: "child",
    }),
    cases: [
      [0, true],
      ["0", false],
    ],
  };
  await verify(matrix);
  for (const ref of [
    "https://example.org/missing",
    "https://example.org/a#/missing",
    "#/constructor",
    "#/%ZZ",
    "#/bad~2escape",
  ]) {
    expect(() => fromJsonSchema({ $ref: ref }, { externalSchemas })).toThrow(
      UnsupportedJsonSchemaError,
    );
  }
});

test("unevaluatedProperties collects only successful same-instance annotations across scopes", async () => {
  const branches = ["a", "b"].map((k) => ({
    properties: { [k]: { type: "number" } },
    required: [k],
  }));
  const matrix: Matrix = {};
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const cases: Case[] = [];
    for (const a of [1, null, undefined])
      for (const b of [2, null, undefined])
        for (const extra of [false, true]) {
          const x = {
            ...(a !== undefined ? { a } : {}),
            ...(b !== undefined ? { b } : {}),
            ...(extra ? { extra: 1 } : {}),
          };
          const n = Number(a === 1) + Number(b === 2);
          cases.push([
            x,
            !extra &&
              a !== null &&
              b !== null &&
              (key === "anyOf" ? n > 0 : key === "oneOf" ? n === 1 : n === 2),
          ]);
        }
    matrix[key] = {
      schema: fromJsonSchema({ [key]: branches, unevaluatedProperties: false }),
      cases,
    };
  }
  const tests: Case[] = [
    [{}, true],
    [{ a: 1 }, true],
    [{ a: "bad" }, false],
    [{ b: 1 }, false],
  ];
  matrix.Chosen = {
    schema: fromJsonSchema({ anyOf: [true, branches[0]], unevaluatedProperties: false }),
    cases: tests,
  };
  matrix.Invert = {
    schema: fromJsonSchema({ not: { anyOf: [true, branches[0]], unevaluatedProperties: false } }),
    cases: tests.map(([x, ok]) => [x, !ok]),
  };
  matrix.Scoped = {
    schema: fromJsonSchema({
      properties: { a: true },
      $defs: { closed: { unevaluatedProperties: false } },
      $ref: "#/$defs/closed",
    }),
    cases: [
      [{}, true],
      [{ a: 1 }, false],
    ],
  };
  matrix.Refs = {
    schema: fromJsonSchema({
      $defs: { base: { properties: { a: true } } },
      $ref: "#/$defs/base",
      unevaluatedProperties: { type: "string" },
    }),
    cases: [
      [{ a: 1, b: "x" }, true],
      [{ a: 1, b: 1 }, false],
    ],
  };
  matrix.Other = {
    schema: fromJsonSchema({
      anyOf: [{ additionalProperties: true }, true],
      unevaluatedProperties: false,
    }),
    cases: [
      [{ a: 1 }, true],
      [[], true],
      [1, true],
    ],
  };
  matrix.Conditional = {
    schema: fromJsonSchema({
      if: { properties: { a: true }, required: ["a"] },
      then: { properties: { b: true } },
      else: { properties: { c: true } },
      unevaluatedProperties: false,
    }),
    cases: [
      [{ a: 1, b: 2 }, true],
      [{ c: 1 }, true],
      [{ b: 1 }, false],
      [{ a: 1, c: 2 }, false],
    ],
  };
  matrix.Deps = {
    schema: fromJsonSchema({
      properties: { a: true },
      dependentSchemas: { a: { properties: { b: true } } },
      patternProperties: { "^c": true },
      unevaluatedProperties: false,
    }),
    cases: [
      [{ a: 1, b: 2, c3: 3 }, true],
      [{ b: 2 }, false],
      [{ cc: true }, true],
    ],
  };
  await verify(matrix);
});

test("templates preserve part-local captures, flags, literal delimiters and semantic format checks", async () => {
  const matrix: Matrix = {};
  const word = s.string({ pattern: /^([ab])\1$/ });
  for (const [i, sep] of ["/", "\n", "", '"', "\u2028", "\\$", "😀"].entries()) {
    const cases: Case[] = [];
    for (const a of ["aa", "bb", "ab", ""])
      for (const b of ["aa", "bb", "ab", ""])
        cases.push([a + sep + b, ["aa", "bb"].includes(a) && ["aa", "bb"].includes(b)]);
    matrix["Parts" + i] = { schema: s.templateLiteral([word, sep, word]), cases };
  }
  const upper = /^\p{Lu}+$/guy;
  upper.lastIndex = 4;
  Object.freeze(upper);
  const field = s.string({ pattern: upper });
  const values = ["ABC", "AX", "ΑΒ", "ä", "A1", "", "A\nA", "🍎"];
  const cases = values.map((word): Case => [word, /^\p{Lu}+$/u.test(word)]);
  matrix.Single = { schema: field, cases };
  matrix.Key = {
    schema: s.templateLiteral(["/", field, "/"]),
    cases: cases.map(([x, ok]) => ["/" + String(x) + "/", ok]),
  };
  matrix.Mail = {
    schema: s.templateLiteral(["to:", s.email()]),
    cases: [
      ["to:a@[127.0.0.1]", true],
      ['to:"@"@x', true],
      ["to:a@[300.0.0.1]", false],
      ["to:a@[IPv6::::]", false],
    ],
  };
  const digit = s.string({ min: 1, max: 2 });
  const pair = s.templateLiteral([digit, s.enum(["a", "ab"]), s.nonNegativeInt()]);
  const matching: Case[] = [];
  for (const prefix of ["", "b", "bb", "bbb"])
    for (const tag of ["a", "ab", "x"])
      for (const n of ["0", "12", "01", "-1"]) {
        const text = prefix + tag + n;
        matching.push([text, /^[\s\S]{1,2}(?:a|ab)(?:0|[1-9]\d*)$/.test(text)]);
      }
  matrix.Pair = { schema: pair, cases: matching };
  await verify(matrix);
  expect(upper.lastIndex).toBe(4);
});

test("template parts backtrack across alternatives and lazy quantifiers to consume the full span", async () => {
  const matrix: Matrix = {};
  for (const [i, pattern] of [/a|ab/, /a+?/, /x|XY/iy, /^a.*?/s, /a|b$/m, /^\w+?$/g].entries()) {
    const expected = new RegExp(
      `(?<![\\s\\S])(?:${pattern.source})(?![\\s\\S])`,
      pattern.flags.replace(/[gy]/g, ""),
    );
    const cases: Case[] = ["", "a", "aa", "ab", "aa\nc", "xy", "b", "abc", "bc", "ba", "A\nb"].map(
      (x) => ["X" + x + "Y", expected.test(x)],
    );
    matrix["Backtrack" + i] = {
      schema: s.templateLiteral(["X", s.string({ pattern }), "Y"]),
      cases,
    };
  }
  await verify(matrix);
});

test("template fingerprints retain Unicode mode and semantic formats across unions", async () => {
  const unicode = s.templateLiteral([s.string({ pattern: /^.$/u })]);
  const unit = s.templateLiteral([s.string({ pattern: /^.$/ })]);
  for (const wrap of [(x: AnySchema) => x, (x: AnySchema) => s.union([x, s.null()])]) {
    expect(diffSchemas(wrap(unicode), wrap(unit)).compatible).toBe(false);
    expect(diffSchemas(wrap(unicode), wrap(unicode)).compatible).toBe(true);
  }
  const cases: Case[] = ["a", "😀", "α", "ab", "\n"].map((x) => [x, /^.$/u.test(x)]);
  await verify({
    Unicode: { schema: unicode, cases },
    Units: { schema: unit, cases: cases.map(([x]) => [x, /^.$/.test(String(x))]) },
  });
});

test("reusing a schema object and serializing it to JSON yield the same URI scopes", async () => {
  const shared = { $ref: "#/$defs/t" };
  const child = ($id: string, type: string) => ({
    $id,
    $defs: { t: { type } },
    properties: { v: shared },
  });
  const raw = {
    $id: "https://example.org/root",
    properties: { a: child("a", "number"), b: child("b", "string") },
  };
  const cases: Case[] = [];
  for (const a of [1, "1", true])
    for (const b of [1, "1", true])
      cases.push([{ a: { v: a }, b: { v: b } }, typeof a === "number" && typeof b === "string"]);
  await verify({
    Shared: { schema: fromJsonSchema(raw), cases },
    Clone: { schema: fromJsonSchema(JSON.parse(JSON.stringify(raw))), cases },
  });
});

test("independent recursive imports compose without sharing lazy targets", async () => {
  const tree = (type: string) =>
    fromJsonSchema({ type: "object", properties: { v: { type }, child: { $ref: "#" } } });
  const cases: Case[] = [];
  for (const a of [1, "1", true])
    for (const b of [1, "1", true])
      cases.push([
        { a: { child: { v: a } }, b: { child: { v: b } } },
        typeof a === "number" && typeof b === "string",
      ]);
  await verify({ Trees: { schema: s.object({ a: tree("number"), b: tree("string") }), cases } });
});

test("refinement subschemas inherit the remaining recursion budget at every depth", async () => {
  const next = { $ref: "#" };
  for (const maxDepth of [1, 2, 3]) {
    const matrix: Matrix = {};
    for (const [key, rule] of Object.entries({
      Properties: { properties: { x: next } },
      Pattern: { patternProperties: { "^x$": next } },
      Additional: { additionalProperties: next },
      Unseen: { unevaluatedProperties: next },
      Depends: { dependentSchemas: { x: { properties: { x: next } } } },
      Tuple: { prefixItems: [next] },
      Tail: { items: [], additionalItems: next },
    })) {
      const array = key === "Tuple" || key === "Tail";
      const cases: Case[] = [];
      let data: unknown = array ? [] : {};
      for (let depth = 1; depth < 6; depth++) {
        cases.push([data, depth <= maxDepth]);
        data = array ? [data] : { x: data };
      }
      matrix[key] = {
        schema: fromJsonSchema({ type: array ? "array" : "object", ...rule }),
        cases,
      };
    }
    await verify(matrix, { maxDepth });
  }
});

test("templates from separate realms retain distinct cache keys", async () => {
  const part = (expr: string) =>
    s.templateLiteral([s.string({ pattern: runInNewContext(expr) as RegExp })]);
  const schema = s.object({ a: part("/a/"), b: part("/b/") });
  const cases: Case[] = [];
  for (const a of ["a", "b", ""])
    for (const b of ["a", "b", ""]) cases.push([{ a, b }, a === "a" && b === "b"]);
  await verify({ Mixed: { schema, cases } });
});

test("overlapping template length ranges do not lose repeated separators or empty spans", async () => {
  const cases: Case[] = [];
  for (const n of [0, 1, 2, 5, 4000])
    for (const suffix of ["!", "?"]) {
      const input = "a/".repeat(n) + suffix;
      cases.push([input, n > 0 && suffix === "!"]);
    }
  await verify({
    Separated: { schema: s.templateLiteral([s.string(), "/", s.string(), "!"]), cases },
  });
});

test("retrieval URIs, canonical identifiers, local anchors and pointers resolve to the same document", async () => {
  const matrix: Matrix = {};
  const doc = {
    $id: "https://schemas.example.org/types",
    $defs: { num: { $anchor: "amount", type: "integer" } },
    $ref: "#amount",
  };
  const opts = { baseUri: "https://example.org/api/app", externalSchemas: { "./types": doc } };
  for (const [i, ref] of [
    "./types",
    "https://schemas.example.org/types#amount",
    "./types#/$defs/num",
    "https://schemas.example.org/types#",
  ].entries()) {
    matrix["Amount" + i] = {
      schema: fromJsonSchema({ $ref: ref, examples: [{ $id: doc.$id }] }, opts),
      cases: [
        [0, true],
        [2.5, false],
        ["1", false],
      ],
    };
  }
  await verify(matrix);
  for (const schema of [
    { $ref: "#" },
    { $ref: 7 },
    { $ref: "http://[" },
    { $ref: "#missing" },
    { $ref: "#/$defs/list/allOf/00", $defs: { list: { allOf: [true] } } },
    { $defs: { a: { $id: "duplicate" }, b: { $id: "duplicate" } } },
    { dependencies: { a: ["v", 1] } },
    { dependentSchemas: [] },
    { dependentRequired: { x: false } },
  ]) {
    expect(() => fromJsonSchema(schema, opts)).toThrow(UnsupportedJsonSchemaError);
  }
});

test("templates compose nested alternatives, primitive spellings and length ranges", async () => {
  const options = [
    [s.boolean(), /^(?:true|false)$/],
    [s.literal("xy"), /^xy$/],
    [s.null(), /^null$/],
    [s.undefined(), /^undefined$/],
    [s.int(), /^-?(?:0|[1-9]\d*)$/],
    [s.number(), /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/],
    [s.number({ min: 0 }), /^(?:0|[1-9]\d*)(?:\.\d+)?$/],
    [s.bigint(), /^-?\d+$/],
    [s.bigint({ min: 0n }), /^\d+$/],
    [
      s
        .union([s.string({ min: 2, max: 3 }), s.null()])
        .optional()
        .readonly(),
      /^(?:[\s\S]{2,3}|null)$/,
    ],
    [s.string({ min: 1 }), /^[\s\S]+$/],
  ] as const;
  const matrix: Matrix = {};
  for (const [i, [schema, re]] of options.entries()) {
    const nested = s.templateLiteral(["(", schema, ")"]);
    const cases: Case[] = [
      "",
      "x",
      "xy",
      "true",
      "false",
      "null",
      "undefined",
      "01",
      "1",
      "-1",
      "-0.3",
      "2.7",
      "a\nb",
      "😀",
    ].map((x) => ["[(" + x + ")]", re.test(x)]);
    matrix["Primitive" + i] = { schema: s.templateLiteral(["[", nested, "]"]), cases };
  }
  for (const n of [0, 1, 2]) {
    const range = s.string({ min: n, max: n + 2 });
    const cases: Case[] = [];
    for (let len = 0; len < 10; len++)
      cases.push(["a".repeat(len), len >= 2 * n && len <= 2 * n + 4]);
    matrix["Range" + n] = { schema: s.templateLiteral([range, range]), cases };
  }
  await verify(matrix);
  expect(() => s.templateLiteral([s.object({})])).toThrow(/Unsupported IR/);
  expect(() =>
    analyzeSchema(s.templateLiteral([s.union([s.string({ pattern: /^(a+)+$/ }), s.int()])]), {
      rejectReDoS: true,
    }),
  ).toThrow(/ReDoS/);
  expect(
    analyzeSchema(s.templateLiteral(["to:", s.email()]), { rejectReDoS: true }).warnings,
  ).toEqual([]);
});

test("I17: every constraint applies to the same span of a composed template", async () => {
  const matrix: Matrix = {};
  const words = [
    "",
    "AB",
    "ABC",
    "ab",
    "abc",
    "abbc",
    "abcd",
    "ac",
    "abcde",
    "a@b",
    "ab@b",
    "a@-x",
    "a@c",
    "a@longb",
  ];
  const strings = [
    s.string({ min: 3, max: 4, pattern: /^[abc]+$/i }),
    s.string({ startsWith: "a", includes: "b", endsWith: "c" }),
    s.email({ max: 5, pattern: /^a.*b$/ }),
  ];
  for (const [i, field] of strings.entries()) {
    matrix["Text" + i] = {
      schema: s.templateLiteral(["/", field, "/"]),
      cases: words.map((x) => ["/" + x + "/", field.is(x)]),
    };
  }
  for (const [i, field] of [
    s.int({ min: 2, max: 11 }),
    s.safeInt(),
    s.number({ exclusiveMin: -2, exclusiveMax: 2, multipleOf: 0.25 }),
  ].entries()) {
    matrix["Number" + i] = {
      schema: s.templateLiteral(["/", field, "/"]),
      cases: ["-2", "-1.75", "0", "0.1", "1.25", "2", "10", "11", "12", "9007199254740992"].map(
        (x) => ["/" + x + "/", field.is(Number(x))],
      ),
    };
  }
  const big = 10n ** 24n;
  matrix.Big = {
    schema: s.templateLiteral([s.bigint({ min: big, max: big + 2n }), "!"]),
    cases: [-1n, 0n, 1n, 2n, 3n].map((d) => [String(big + d) + "!", d >= 0n && d <= 2n]),
  };
  await verify(matrix);
});

test("standalone and combined anyOf, oneOf, allOf and enum reject invalid values consistently", () => {
  for (const invalid of [null, true, false, 42, "bad", {}]) {
    for (const kw of ["anyOf", "oneOf", "allOf", "enum"] as const) {
      expect(() => fromJsonSchema({ [kw]: invalid })).toThrow(UnsupportedJsonSchemaError);
      expect(() => fromJsonSchema({ type: "string", [kw]: invalid })).toThrow(
        UnsupportedJsonSchemaError,
      );
    }
  }
  for (const kw of ["anyOf", "oneOf", "allOf"] as const) {
    expect(() => fromJsonSchema({ [kw]: [] })).toThrow(UnsupportedJsonSchemaError);
    expect(() => fromJsonSchema({ type: "string", [kw]: [] })).toThrow(UnsupportedJsonSchemaError);
  }
  const combinedEmptyEnum = fromJsonSchema({ type: "string", enum: [] });
  expect(combinedEmptyEnum.is("a")).toBe(false);
  expect(combinedEmptyEnum.is(1)).toBe(false);
});

test("llm-strict flattens optional custom-wire codecs and unions into a single anyOf with null", () => {
  const schema = s.object({
    count: s.coerce.int().optional(),
    flag: s.codec.stringBool().describe("boolean flag").optional(),
    choice: s.union([s.string(), s.int()]).optional(),
    nullableStr: s.string().nullable().optional(),
    requiredCount: s.coerce.int(),
  });
  const js = toJsonSchema(schema, { target: "llm-strict" });
  const props = js.properties as Record<string, Record<string, unknown>>;
  expect(js.additionalProperties).toBe(false);
  expect(js.required).toEqual(["count", "flag", "choice", "nullableStr", "requiredCount"]);
  expect(props.count).toEqual({
    anyOf: [{ type: "integer" }, { type: "string" }, { type: "null" }],
  });
  expect(props.flag).toEqual({
    anyOf: [{ type: "boolean" }, { type: "string" }, { type: "null" }],
    description: "boolean flag",
  });
  expect(props.choice).toEqual({
    anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }],
  });
  expect(props.nullableStr).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
  expect(props.requiredCount).toEqual({
    anyOf: [{ type: "integer" }, { type: "string" }],
  });
  const rt = fromJsonSchema(js);
  expect(
    rt.is({ count: null, flag: "true", choice: null, nullableStr: null, requiredCount: "5" }),
  ).toBe(true);
  expect(rt.is({ count: 3, flag: null, choice: "a", nullableStr: "ok", requiredCount: 5 })).toBe(
    true,
  );
  expect(
    rt.is({ count: true, flag: null, choice: null, nullableStr: null, requiredCount: 5 }),
  ).toBe(false);
});
