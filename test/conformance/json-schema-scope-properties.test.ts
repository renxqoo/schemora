import { walkNodes } from "../../src/ir/traverse.ts";
import { expect, test } from "bun:test";
import { refIs } from "../../src/ref/index.ts";
import { fromJsonSchema, UnsupportedJsonSchemaError } from "../../src/index.ts";
import {
  compileAndLoadAot,
  verifyIdentity,
  type IdentityCase as Case,
  type IdentityMatrix as Matrix,
} from "./property-support.ts";

const values = [0, 1, 1.5, "x", false, null] as const;
const baseUri = "https://schemas.example.org/main";

test("the same list specializes to each calling resource in either traversal order", async () => {
  const matrix: Matrix = {};
  for (const [i, name] of ["item", "__proto__", "constructor", "root"].entries()) {
    for (const [j, ref] of [name, "#" + name].entries()) {
      const list = {
        type: "array",
        items: { $dynamicRef: ref },
        $defs: { fallback: { $dynamicAnchor: name, type: "boolean" } },
      };
      const caller = (type: string) => ({
        $ref: "middle",
        $defs: { constraint: { $dynamicAnchor: name, type } },
      });
      const externalSchemas = {
        "number-list": caller("integer"),
        "text-list": caller("string"),
        middle: { $ref: "list", $defs: { unused: { $dynamicAnchor: name, type: "null" } } },
        list,
      };
      for (const reverse of [false, true]) {
        const a = { $ref: "number-list" },
          b = { $ref: "text-list" };
        const raw = { type: "object", properties: reverse ? { b, a } : { a, b } };
        const cases: Case[] = [];
        for (const x of values)
          for (const y of values) {
            cases.push([{ a: [x], b: [y] }, Number.isInteger(x) && typeof y === "string"]);
          }
        matrix[`Lists${i}${j}${Number(reverse)}`] = {
          schema: fromJsonSchema(raw, { baseUri, externalSchemas }),
          cases,
        };
      }
    }
  }
  await verifyIdentity(matrix);
});

test("only dynamic URI fragments rebind, including encoded names and retrieval aliases", async () => {
  const matrix: Matrix = {};
  for (const [i, kind] of ["$anchor", "$dynamicAnchor"].entries()) {
    const target = { [kind]: "slot", type: "integer" };
    const opts = {
      baseUri,
      externalSchemas: {
        types: { $id: "https://registry.example.org/canonical", $defs: { target } },
        direct: { $dynamicAnchor: "slot", type: "integer" },
      },
    };
    for (const [j, keyword] of ["$ref", "$dynamicRef"].entries()) {
      for (const [k, uri] of [
        "types#slot",
        "types#%73lot",
        "types#/$defs/target",
        "direct",
        "https://registry.example.org/canonical#slot",
      ].entries()) {
        const schema = fromJsonSchema(
          { [keyword]: uri, $defs: { outer: { $dynamicAnchor: "slot", type: "string" } } },
          opts,
        );
        const rebound =
          kind === "$dynamicAnchor" && keyword === "$dynamicRef" && [0, 1, 4].includes(k);
        matrix[`Alias${i}${j}${k}`] = {
          schema,
          cases: values.map((v) => [v, rebound ? typeof v === "string" : Number.isInteger(v)]),
        };
      }
    }
  }
  await verifyIdentity(matrix);
});

test("a named dynamic reference cannot collide with the importer's synthetic root URI", async () => {
  const matrix: Matrix = {};
  for (const [i, name] of ["root", "items", "child"].entries()) {
    const raw = {
      type: "array",
      items: { $dynamicRef: name },
      $defs: { rule: { $dynamicAnchor: name, type: "integer" } },
    };
    matrix["Named" + i] = {
      schema: fromJsonSchema(raw),
      cases: values.map((v) => [[v], Number.isInteger(v)]),
    };
  }
  await verifyIdentity(matrix);
});

test("dynamic and recursive overrides require both the target and the caller to participate", async () => {
  const matrix: Matrix = {};
  for (const [i, kind] of ["recursive", "dynamic"].entries()) {
    for (const outer of [true, false])
      for (const inner of [true, false])
        for (const plain of [true, false]) {
          const anchor = (active: boolean) =>
            kind === "recursive"
              ? { $recursiveAnchor: active }
              : active
                ? { $dynamicAnchor: "node" }
                : { $anchor: "node" };
          const key = plain ? "$ref" : kind === "dynamic" ? "$dynamicRef" : "$recursiveRef";
          const next = { [key]: kind === "dynamic" ? "#node" : "#" };
          const base = { ...anchor(inner), type: "object", properties: { next } };
          const raw = { ...anchor(outer), $ref: "middle", properties: { tag: { type: "string" } } };
          const opts = { baseUri, externalSchemas: { middle: { $ref: "tree" }, tree: base } };
          const cases: Case[] = [];
          for (const depth of [0, 1, 2, 4])
            for (const tag of [0, false, "ok"]) {
              let node: unknown = { tag };
              for (let d = 0; d < depth; d++) node = { next: node };
              cases.push([
                node,
                typeof tag === "string" || (depth > 0 && (plain || !inner || !outer)),
              ]);
            }
          matrix[`Tree${i}${Number(outer)}${Number(inner)}${Number(plain)}`] = {
            schema: fromJsonSchema(raw, opts),
            cases,
          };
        }
  }
  await verifyIdentity(matrix);
});

test("the recursion budget also applies through dynamic item and property annotations", async () => {
  for (const maxDepth of [1, 2, 4]) {
    const matrix: Matrix = {};
    for (const [i, [anchors, link]] of [
      [{ $recursiveAnchor: true }, { $recursiveRef: "#" }],
      [{ $dynamicAnchor: "node" }, { $dynamicRef: "#node" }],
      [{ $dynamicAnchor: "node" }, { $dynamicRef: "node" }],
    ].entries()) {
      for (const arrays of [false, true]) {
        const keyword = arrays ? "unevaluatedItems" : "unevaluatedProperties";
        const raw = { ...anchors, type: arrays ? "array" : "object", [keyword]: link };
        const cases: Case[] = [];
        let v: unknown = arrays ? [] : {};
        for (let depth = 1; depth <= 6; depth++) {
          cases.push([v, depth <= maxDepth]);
          v = arrays ? [v] : { next: v };
        }
        matrix[`Depth${i}${Number(arrays)}`] = { schema: fromJsonSchema(raw), cases };
      }
    }
    await verifyIdentity(matrix, { maxDepth });
  }
});

function arraysOf<T>(alphabet: readonly T[], maxLength: number): T[][] {
  const all: T[][] = [[]];
  let level: T[][] = [[]];
  for (let i = 0; i < maxLength; i++) {
    level = level.flatMap((prefix) => alphabet.map((v) => [...prefix, v]));
    all.push(...level);
  }
  return all;
}

test("unevaluatedItems sees the union of successful prefix and sparse contains matches", async () => {
  const matrix: Matrix = {};
  const samples = arraysOf([0, "a", false, null], 4);
  const prefix = { prefixItems: [true, { type: "string" }] };
  const sparse = { contains: { type: "integer" }, minContains: 1, maxContains: 2 };
  for (const reverse of [true, false])
    for (const allowNull of [true, false]) {
      const branches = reverse ? [sparse, prefix, true] : [true, prefix, sparse];
      const raw = { anyOf: branches, unevaluatedItems: allowNull ? { type: "null" } : false };
      const cases: Case[] = samples.map((a) => {
        const hits = a.filter(Number.isInteger).length;
        const prefixOK = a.length < 2 || typeof a[1] === "string";
        const valid = a.every(
          (item, index) =>
            (prefixOK && index < 2) ||
            (hits >= 1 && hits <= 2 && Number.isInteger(item)) ||
            (allowNull && item === null),
        );
        return [a, valid];
      });
      matrix[`Sparse${Number(reverse)}${Number(allowNull)}`] = {
        schema: fromJsonSchema(raw),
        cases,
      };
    }
  await verifyIdentity(matrix);
});

test("coverage stays at the same instance and the same collection kind", async () => {
  const matrix: Matrix = {};
  for (const [i, child] of [
    { unevaluatedItems: true },
    { items: true },
    { contains: true, minContains: 0 },
    { unevaluatedProperties: true },
    { additionalProperties: true },
  ].entries()) {
    const arrays = i < 3;
    const cases: Case[] = [
      [[], true],
      [{}, true],
      [0, true],
      ["x", true],
    ];
    for (const v of values) cases.push([[v], arrays], [{ 0: v }, !arrays]);
    matrix["Kinds" + i] = {
      schema: fromJsonSchema({
        allOf: [child],
        unevaluatedItems: false,
        unevaluatedProperties: false,
      }),
      cases,
    };
  }
  for (const [i, form] of ["items", "prefixItems"].entries()) {
    const cases: Case[] = arraysOf([1, 2, 3], 3).map((a) => [[a], a.length <= 1]);
    const inner = { [form]: [true], unevaluatedItems: false };
    const raw = {
      [form]: [inner],
      allOf: [{ [form]: [{ items: true }] }],
      unevaluatedItems: false,
    };
    matrix["Child" + i] = { schema: fromJsonSchema(raw), cases };
  }
  await verifyIdentity(matrix);
});

test("invalid and non-descending references fail at import without recursive evaluation", () => {
  for (const raw of [
    { $dynamicRef: "#missing" },
    { $dynamicRef: 42 },
    { $recursiveRef: false },
    { $recursiveRef: "other" },
    { $dynamicAnchor: "" },
    { $dynamicAnchor: "bad name" },
    { $recursiveAnchor: "true" },
    { $dynamicAnchor: "self", $dynamicRef: "#self" },
    { $recursiveAnchor: true, $recursiveRef: "#" },
    { $defs: { one: { $anchor: "duplicate" }, two: { $dynamicAnchor: "duplicate" } } },
    { unevaluatedItems: "invalid" },
  ]) {
    expect(() => fromJsonSchema(raw)).toThrow(UnsupportedJsonSchemaError);
  }
});

test("evaluating annotations across a recursive reference spends the same depth as its validator", async () => {
  for (const maxDepth of [1, 2, 3]) {
    const matrix: Matrix = {};
    for (const arrays of [false, true]) {
      const link = { $dynamicRef: "#node" };
      const branch = arrays ? { prefixItems: [link] } : { properties: { x: link } };
      const schema = fromJsonSchema({
        $defs: { tree: { $dynamicAnchor: "node", anyOf: [true, branch] } },
        $ref: "#node",
        [arrays ? "unevaluatedItems" : "unevaluatedProperties"]: false,
      });
      const empty = arrays ? [] : {};
      const nested = arrays ? [empty] : { x: empty };
      matrix["Recursive" + Number(arrays)] = {
        schema,
        cases: [
          [empty, true],
          [nested, maxDepth >= 2],
        ],
      };
    }
    await verifyIdentity(matrix, { maxDepth });
  }
});

test("declared drafts control contains annotations through embedded resources", async () => {
  const matrix: Matrix = {};
  for (const [i, version] of ["2019-09", "2020-12"].entries()) {
    const schema = fromJsonSchema({
      $schema: "https://json-schema.org/draft/" + version + "/schema",
      allOf: [{ $id: "nested", contains: { type: "integer" }, minContains: 0 }],
      unevaluatedItems: false,
    });
    matrix["Draft" + i] = {
      schema,
      cases: arraysOf([0, "x"], 3).map((a) => [
        a,
        a.length === 0 || (version === "2020-12" && a.every(Number.isInteger)),
      ]),
    };
  }
  await verifyIdentity(matrix);
});

test("bare names in declared 2020-12 schemas remain URI references", async () => {
  for (const name of ["slot", "v1"]) {
    const raw = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: { local: { $dynamicAnchor: name, type: "string" } },
      items: { $dynamicRef: name },
    };
    expect(() => fromJsonSchema(raw, { baseUri })).toThrow(UnsupportedJsonSchemaError);
    await verifyIdentity({
      Uri: {
        schema: fromJsonSchema(raw, { baseUri, externalSchemas: { [name]: { type: "integer" } } }),
        cases: values.map((v) => [[v], Number.isInteger(v)]),
      },
    });
  }
});

test("a detached recursive flag cannot bind a resource that evaluation never entered", async () => {
  const matrix: Matrix = {};
  for (const [i, flag] of [false, true].entries()) {
    const raw = { $defs: { unused: { $recursiveAnchor: flag, type: "string" } }, $ref: "tree" };
    const tree = {
      $recursiveAnchor: true,
      type: "object",
      properties: { child: { $recursiveRef: "#" } },
    };
    matrix["Detached" + i] = {
      schema: fromJsonSchema(raw, { baseUri, externalSchemas: { tree } }),
      cases: [
        [{ child: {} }, true],
        [{ child: "" }, false],
      ],
    };
  }
  await verifyIdentity(matrix);
});

test("recursive annotation replay stays bounded and never reuses answers across calls", async () => {
  const next = { $dynamicRef: "#node" };
  const contains = { contains: next, minContains: 0 };
  const variants = [contains, { allOf: [contains] }, { anyOf: [{ prefixItems: [next] }, true] }];
  for (const variant of variants) {
    const tree = fromJsonSchema({
      $dynamicAnchor: "node",
      type: "array",
      ...variant,
      unevaluatedItems: false,
    });
    const { mod, cleanup } = await compileAndLoadAot({ Tree: tree });
    try {
      for (const testValue of [
        (v: unknown) => refIs(tree, v),
        mod.isTree as (v: unknown) => boolean,
      ]) {
        for (const depth of [4, 8, 12]) {
          let reads = 0;
          const leaf: unknown[] = [];
          let node: unknown[] = leaf;
          for (let i = 0; i < depth; i++) {
            const child = node;
            node = Object.defineProperty([], "0", {
              enumerable: true,
              get() {
                reads++;
                return child;
              },
            });
          }
          expect(testValue(node)).toBe(true);
          // A generous linear bound permits independent validation and
          // annotation passes. Replaying the whole subtree at each level
          // takes over twelve thousand reads for twelve singletons.
          expect(reads).toBeLessThan(40 * depth);
          leaf.push(0);
          expect(testValue(node)).toBe(false);
          leaf.pop();
          expect(testValue(node)).toBe(true);
        }
      }
    } finally {
      await cleanup();
    }
  }
});

test("both reference forms keep full URI identity for static targets, including boolean documents", async () => {
  const matrix: Matrix = {};
  for (const [i, resource] of ["https://example.org/types", "urn:example:types"].entries()) {
    const uri = resource + "#slot";
    for (const [j, target] of [false, true, { type: "integer" }].entries()) {
      const opts = { externalSchemas: { [uri]: target } };
      for (const [k, keyword] of ["$ref", "$dynamicRef"].entries()) {
        matrix[`External${i}${j}${k}`] = {
          schema: fromJsonSchema({ [keyword]: uri }, opts),
          cases: values.map((v) => [v, typeof target === "boolean" ? target : Number.isInteger(v)]),
        };
      }
    }
    matrix["Definition" + i] = {
      schema: fromJsonSchema({ $ref: uri, definitions: { a: { $id: uri, type: "integer" } } }),
      cases: values.map((v) => [v, Number.isInteger(v)]),
    };
  }
  await verifyIdentity(matrix);
});

test("plain-name anchors follow the declared draft's grammar", async () => {
  const matrix: Matrix = {};
  for (const [i, name] of ["a:b", "v1:item", "a:b.c-d"].entries()) {
    const raw = { $defs: { item: { $anchor: name, type: "integer" } }, $ref: "#" + name };
    for (const suffix of ["", "#"]) {
      matrix[`Legacy${i}${suffix.length}`] = {
        schema: fromJsonSchema({
          ...raw,
          $schema: "https://json-schema.org/draft/2019-09/schema" + suffix,
        }),
        cases: values.map((v) => [v, Number.isInteger(v)]),
      };
    }
    expect(() =>
      fromJsonSchema({ ...raw, $schema: "https://json-schema.org/draft/2020-12/schema" }),
    ).toThrow(UnsupportedJsonSchemaError);
  }
  await verifyIdentity(matrix);
});

test("unused anchors do not change the depth of a cycle through another document", async () => {
  for (const maxDepth of [1, 2, 3]) {
    const matrix: Matrix = {};
    for (const [i, anchor] of [
      {},
      { $dynamicAnchor: "unused" },
      { $recursiveAnchor: true },
    ].entries()) {
      const raw = {
        $id: baseUri,
        $dynamicAnchor: "node",
        type: "array",
        unevaluatedItems: { $ref: "tree" },
      };
      const tree = { ...anchor, $dynamicRef: "main#node" };
      const schema = fromJsonSchema(raw, {
        externalSchemas: { "https://schemas.example.org/tree": tree },
      });
      const cases: Case[] = [];
      let value: unknown = [];
      for (let n = 1; n < 6; n++) {
        cases.push([value, n <= maxDepth]);
        value = [value];
      }
      matrix["Cycle" + i] = { schema, cases };
    }
    await verifyIdentity(matrix, { maxDepth });
  }
});

test("unused dynamic names preserve sharing on a diamond-shaped reference graph", () => {
  for (const n of [2, 5, 9, 12]) {
    const defs = Object.fromEntries(
      Array.from({ length: n + 1 }, (_, i) => {
        const next = { $ref: "s" + (i + 1) };
        const branch =
          i === n
            ? { type: "string" }
            : { anyOf: [next, { $id: "t" + i, $dynamicAnchor: "unused" + i, ...next }] };
        return ["s" + i, { $id: "s" + i, ...branch }];
      }),
    );
    const schema = fromJsonSchema({ $ref: "s0", $defs: defs });
    let count = 0;
    walkNodes(schema.__ir, () => {
      count++;
    });
    expect(count).toBeLessThan(5 * (n + 1));
    expect(refIs(schema, "ok")).toBe(true);
  }
});

test("top-level sibling anyOf and unevaluatedProperties share one synchronous match cache and drop it on exit", async () => {
  const branchCount = 20;
  const siblingSchema = fromJsonSchema({
    $defs: {
      shared: {
        type: "object",
        properties: {
          items: {
            type: "array",
            contains: { $ref: "#/$defs/leaf" },
            minContains: 1,
          },
        },
        required: ["items"],
      },
      leaf: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        unevaluatedProperties: false,
      },
    },
    anyOf: Array.from({ length: branchCount }, (_, i) => ({
      $ref: "#/$defs/shared",
      properties: { ["k" + i]: { type: "number" } },
    })),
    unevaluatedProperties: false,
  });

  const repeatedContainsSchema = fromJsonSchema({
    type: "array",
    contains: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    },
    minContains: branchCount,
  });

  const { mod, cleanup } = await compileAndLoadAot({
    Sibling: siblingSchema,
    Repeated: repeatedContainsSchema,
  });
  try {
    for (const testSibling of [
      (v: unknown) => refIs(siblingSchema, v),
      mod.isSibling as (v: unknown) => boolean,
    ]) {
      let reads = 0;
      let okVal: unknown = true;
      let shouldThrow = false;
      const leaf = Object.defineProperty({}, "ok", {
        enumerable: true,
        get() {
          reads++;
          if (shouldThrow) throw new Error("boom");
          return okVal;
        },
      });
      const input: Record<string, unknown> = { items: [leaf] };
      for (let i = 0; i < branchCount; i++) input["k" + i] = i;

      expect(testSibling(input)).toBe(true);
      // Validation reads once + annotation replay across all 20 sibling branches reads once via shared cache.
      // Without withMatchCache, each sibling tore down the cache and caused >= 21 reads.
      expect(reads).toBeLessThanOrEqual(4);

      // Mutating the leaf between calls must be observed immediately (I21).
      okVal = "invalid";
      expect(testSibling(input)).toBe(false);
      okVal = true;
      expect(testSibling(input)).toBe(true);

      // Exceptions during evaluation must still clear the cache before returning.
      shouldThrow = true;
      expect(testSibling(input)).toBe(false);
      shouldThrow = false;
      expect(testSibling(input)).toBe(true);
    }

    for (const testRepeated of [
      (v: unknown) => refIs(repeatedContainsSchema, v),
      mod.isRepeated as (v: unknown) => boolean,
    ]) {
      let reads = 0;
      let okVal: unknown = true;
      const leaf = Object.defineProperty({}, "ok", {
        enumerable: true,
        get() {
          reads++;
          return okVal;
        },
      });
      const repeated = Array.from({ length: branchCount }, () => leaf);
      expect(testRepeated(repeated)).toBe(true);
      expect(reads).toBeLessThanOrEqual(2);

      okVal = 123;
      expect(testRepeated(repeated)).toBe(false);
      okVal = true;
      expect(testRepeated(repeated)).toBe(true);
    }
  } finally {
    await cleanup();
  }
});
