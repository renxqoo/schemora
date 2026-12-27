import { describe, expect, test } from "bun:test";
import { refDecode, refIs, refStringify } from "../../src/ref/interpreter.ts";
import * as AOT from "../fixtures/conformance.gen.ts";
import * as Schemas from "../fixtures/conformance.schema.ts";

describe("Typia Canonical Structures Conformance (AOT === Ref)", () => {
  test("ObjectSimple (3D Geometry Box)", () => {
    const valid = {
      scale: { x: 1, y: 2, z: 3 },
      position: { x: -10.5, y: 0, z: 42.25 },
      rotate: { x: 0.5, y: 1.5, z: -0.5 },
      pivot: { x: 0, y: 0, z: 0 },
    };
    expect(refIs(Schemas.TypiaObjectSimpleSchema, valid)).toBe(true);
    expect(AOT.isTypiaObjectSimple(valid)).toBe(true);
    expect(AOT.decodeTypiaObjectSimple(valid).ok).toBe(true);
    expect(AOT.stringifyTypiaObjectSimple(valid)).toBe(JSON.stringify(valid));

    const badNaN = { ...valid, pivot: { x: Number.NaN, y: 0, z: 0 } };
    expect(AOT.isTypiaObjectSimple(badNaN)).toBe(false);
    expect(refIs(Schemas.TypiaObjectSimpleSchema, badNaN)).toBe(false);
  });

  test("ObjectHierarchical (5-level deep Customer -> Member -> Enterprise)", () => {
    const ts = { time: 1700000000, zone: 8 };
    const validWithEnterprise = {
      id: 1,
      channel: {
        id: 2,
        code: "web",
        name: "Web Store",
        sequence: 1,
        exclusive: false,
        priority: 5,
        created_at: ts,
      },
      member: {
        id: 10,
        account: { id: 11, code: "acc", created_at: ts },
        enterprise: {
          id: 99,
          account: { id: 100, code: "ent", created_at: ts },
          name: "Acme Corp",
          grade: 3,
          created_at: ts,
        },
        emails: ["a@acme.com", "b@acme.com"],
        created_at: ts,
        authorized: true,
      },
      account: { id: 12, code: "guest", created_at: ts },
      href: "https://shop.example.com",
      referrer: "https://google.com",
      ip: [127, 0, 0, 1] as [number, number, number, number],
      created_at: ts,
    };

    const validNullMember = { ...validWithEnterprise, member: null };

    for (const v of [validWithEnterprise, validNullMember]) {
      expect(refIs(Schemas.TypiaObjectHierarchicalSchema, v)).toBe(true);
      expect(AOT.isTypiaObjectHierarchical(v)).toBe(true);
      expect(AOT.decodeTypiaObjectHierarchical(v).ok).toBe(true);
      expect(AOT.stringifyTypiaObjectHierarchical(v)).toBe(JSON.stringify(v));
    }

    const badIpTuple = { ...validWithEnterprise, ip: [127, 0, 0] };
    expect(AOT.isTypiaObjectHierarchical(badIpTuple)).toBe(false);
    expect(refIs(Schemas.TypiaObjectHierarchicalSchema, badIpTuple)).toBe(false);
  });

  test("ObjectRecursive (Department linked list via lazy $ref)", () => {
    const buildDept = (depth: number): Schemas.Department => ({
      parent: depth > 0 ? buildDept(depth - 1) : null,
      id: depth,
      code: `dept-${depth}`,
      name: `Department ${depth}`,
      sequence: depth,
      created_at: { time: 1700000000 + depth, zone: 0 },
    });

    const deep = buildDept(8);
    expect(refIs(Schemas.TypiaObjectRecursiveSchema, deep)).toBe(true);
    expect(AOT.isTypiaObjectRecursive(deep)).toBe(true);
    const dec = AOT.decodeTypiaObjectRecursive(deep);
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      expect(dec.value).toEqual(deep);
      expect(AOT.stringifyTypiaObjectRecursive(dec.value)).toBe(JSON.stringify(deep));
    }

    // Corrupt leaf at depth 6
    const bad = buildDept(6);
    let cursor: { parent: unknown; id: unknown } = bad;
    for (let i = 0; i < 6; i++) cursor = cursor.parent as { parent: unknown; id: unknown };
    cursor.id = "not-a-number";
    expect(refIs(Schemas.TypiaObjectRecursiveSchema, bad)).toBe(false);
    expect(AOT.isTypiaObjectRecursive(bad)).toBe(false);
    const badRes = AOT.decodeTypiaObjectRecursive(bad);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.issues[0]?.path).toEqual([
        "parent",
        "parent",
        "parent",
        "parent",
        "parent",
        "parent",
        "id",
      ]);
    }
  });

  test("ArrayRecursive (Category tree with nested children arrays)", () => {
    const buildTree = (depth: number, id: number): Schemas.Category => ({
      id,
      code: `cat-${id}`,
      sequence: id,
      created_at: { time: 1700000000, zone: 0 },
      children: depth > 0 ? [buildTree(depth - 1, id * 2), buildTree(depth - 1, id * 2 + 1)] : [],
    });

    const tree = buildTree(4, 1);
    expect(refIs(Schemas.TypiaArrayRecursiveSchema, tree)).toBe(true);
    expect(AOT.isTypiaArrayRecursive(tree)).toBe(true);
    expect(AOT.decodeTypiaArrayRecursive(tree).ok).toBe(true);
    const aotStr = AOT.stringifyTypiaArrayRecursive(tree);
    expect(aotStr).toBe(refStringify(Schemas.TypiaArrayRecursiveSchema, tree));
    expect(JSON.parse(aotStr)).toEqual(tree);

    const badTree = buildTree(3, 1);
    (badTree.children[1]!.children[0] as unknown as Record<string, unknown>).code = 999;
    expect(refIs(Schemas.TypiaArrayRecursiveSchema, badTree)).toBe(false);
    expect(AOT.isTypiaArrayRecursive(badTree)).toBe(false);
  });

  test("TupleHierarchical (5-level nested heterogeneous tuple)", () => {
    const valid: [
      boolean,
      null,
      number,
      [boolean, null, [number, [boolean, string]]],
      [number, [string, boolean, [number, number][]][]],
    ] = [
      true,
      null,
      42,
      [false, null, [3.14, [true, "deep"]]],
      [
        1,
        [
          [
            "a",
            true,
            [
              [1, 2],
              [3, 4],
            ],
          ],
          ["b", false, []],
        ],
      ],
    ];

    expect(refIs(Schemas.TypiaTupleHierarchicalSchema, valid)).toBe(true);
    expect(AOT.isTypiaTupleHierarchical(valid)).toBe(true);
    expect(AOT.decodeTypiaTupleHierarchical(valid).ok).toBe(true);
    expect(AOT.stringifyTypiaTupleHierarchical(valid)).toBe(JSON.stringify(valid));

    const badInner = structuredClone(valid);
    (badInner[3][2][1] as unknown[])[1] = 12345;
    expect(AOT.isTypiaTupleHierarchical(badInner)).toBe(false);
    expect(refIs(Schemas.TypiaTupleHierarchicalSchema, badInner)).toBe(false);
  });

  test("ObjectLiteralProperty (special keys, __proto__, constructor, toString — zero prototype pollution)", () => {
    const valid = Object.create(null) as Record<string, unknown>;
    valid["something-interesting-do-you-want?"] = "yes";
    valid["or-something-crazy-do-you-want?"] = "maybe";
    valid["$id"] = "abc";
    valid["123"] = 456;
    valid["__proto__"] = "safe-string-value";
    valid["constructor"] = "custom-ctor";
    valid["toString"] = "custom-to-string";

    expect(refIs(Schemas.TypiaObjectLiteralPropertySchema, valid)).toBe(true);
    expect(AOT.isTypiaObjectLiteralProperty(valid)).toBe(true);

    const aotDec = AOT.decodeTypiaObjectLiteralProperty(valid);
    const refDec = refDecode(Schemas.TypiaObjectLiteralPropertySchema, valid);
    expect(aotDec.ok).toBe(true);
    expect(refDec.ok).toBe(true);
    if (aotDec.ok && refDec.ok) {
      // Must be own data property, NOT prototype mutation!
      expect(Object.hasOwn(aotDec.value, "__proto__")).toBe(true);
      expect(Object.getOwnPropertyDescriptor(aotDec.value, "__proto__")?.value).toBe(
        "safe-string-value",
      );
      expect(Object.getPrototypeOf(aotDec.value)).toBe(Object.prototype);
      expect(AOT.stringifyTypiaObjectLiteralProperty(aotDec.value)).toBe(
        refStringify(Schemas.TypiaObjectLiteralPropertySchema, refDec.value),
      );
    }

    // Object missing own `toString` / `constructor` must NOT pass via Object.prototype inheritance!
    const missingOwnProtoKeys = {
      "something-interesting-do-you-want?": "yes",
      "or-something-crazy-do-you-want?": "maybe",
      $id: "abc",
      "123": 456,
    };
    expect(refIs(Schemas.TypiaObjectLiteralPropertySchema, missingOwnProtoKeys)).toBe(false);
    expect(AOT.isTypiaObjectLiteralProperty(missingOwnProtoKeys)).toBe(false);
  });

  test("ConstantAtomicUnion (mixed boolean/number/string/object literals)", () => {
    const validList: unknown[] = [false, 1, 2, "three", "four", { key: "key" }];
    const invalidList: unknown[] = [true, 0, 3, "five", null, undefined, { key: "wrong" }, {}];

    for (const v of validList) {
      expect(refIs(Schemas.TypiaConstantAtomicUnionSchema, v)).toBe(true);
      expect(AOT.isTypiaConstantAtomicUnion(v)).toBe(true);
      const d = AOT.decodeTypiaConstantAtomicUnion(v);
      expect(d.ok).toBe(true);
      if (d.ok) expect(AOT.stringifyTypiaConstantAtomicUnion(d.value)).toBe(JSON.stringify(v));
    }
    for (const v of invalidList) {
      expect(refIs(Schemas.TypiaConstantAtomicUnionSchema, v)).toBe(false);
      expect(AOT.isTypiaConstantAtomicUnion(v)).toBe(false);
    }
  });

  test("ToJson / stringify exact parity with JSON.stringify on escape-free, -0, unicode, control chars & surrogates", () => {
    const trickyStrings = [
      "",
      "plain ascii",
      'quote "inside" string',
      "backslash \\ path\\to\\file",
      "line1\nline2\r\ttab",
      "null-byte:\u0000 ctrl:\u001f",
      "中文 🚀 emoji café",
      "lone-high:\ud800 lone-low:\udfff",
      "long-".repeat(100) + '"end"',
    ];

    for (const freeText of trickyStrings) {
      const sample = {
        id: "safe_id-1",
        freeText,
        optNote: freeText,
        num: -0,
      };
      expect(AOT.stringifyStringifyMixed(sample)).toBe(JSON.stringify(sample));
      expect(refStringify(Schemas.StringifyMixedSchema, sample)).toBe(JSON.stringify(sample));
    }

    const withoutOpt = { id: "safe_id-2", freeText: "hi", num: 3.14159 };
    expect(AOT.stringifyStringifyMixed(withoutOpt)).toBe(JSON.stringify(withoutOpt));

    const statuses = ["pending", "paid", "shipped"] as const;
    const cleanArr = Array.from({ length: 100 }, (_, i) => ({
      id: `ord-${i}`,
      status: statuses[i % 3]!,
      amount: i * 17,
      active: i % 2 === 0,
      createdAt: "2026-12-26T06:00:00.000Z",
    }));
    expect(AOT.stringifyStringifyCleanArray(cleanArr)).toBe(JSON.stringify(cleanArr));
  });
});
