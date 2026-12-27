import { describe, expect, test } from "bun:test";
import { fromJsonSchema } from "../../src/json-schema/from-json-schema.ts";
import { toJsonSchema } from "../../src/json-schema/index.ts";
import { refDecode, refEncode, refIs, refStringify } from "../../src/ref/interpreter.ts";
import * as AOT from "../fixtures/exhaustive.gen.ts";
import * as S from "../fixtures/exhaustive.schema.ts";

describe("Six-Ecosystem Exhaustive Edge-Case & Bug-Hunting Matrix (AOT === Ref)", () => {
  test("Zod v4 vector: stateful RegExp /g and /y flags never corrupt lastIndex across repeated calls", () => {
    const valid = { g: "abc123", y: "xyzhello" };
    for (let i = 0; i < 10; i++) {
      expect(refIs(S.GlobalRegexSchema, valid)).toBe(true);
      expect(AOT.isGlobalRegex(valid)).toBe(true);
      expect(refDecode(S.GlobalRegexSchema, valid).ok).toBe(true);
      expect(AOT.decodeGlobalRegex(valid).ok).toBe(true);
    }
    expect(AOT.isGlobalRegex({ g: "nope", y: "xyzhello" })).toBe(false);
    expect(AOT.isGlobalRegex({ g: "abc123", y: "NOPE" })).toBe(false);
  });

  test("Zod v4 / TypeBox vector: exact decimal & huge multipleOf, open intervals, safeInt, huge bigint", () => {
    const valid = {
      decStep: -0.3,
      quarterStep: 8.75,
      intStep: 0,
      hugeEven: 1e308,
      openInterval: 9.999999,
      safe: Number.MIN_SAFE_INTEGER,
      big: -99999999999999999999n,
    };
    expect(refIs(S.NumericTortureSchema, valid)).toBe(true);
    expect(AOT.isNumericTorture(valid)).toBe(true);
    expect(AOT.decodeNumericTorture(valid).ok).toBe(true);

    const badCases: Record<string, unknown>[] = [
      { ...valid, decStep: 0.35 },
      { ...valid, quarterStep: 8.75000000000001 }, // Classic false-positive trap
      { ...valid, intStep: 1e-20 }, // Sub-epsilon trap
      { ...valid, hugeEven: 3 },
      { ...valid, openInterval: -10 },
      { ...valid, openInterval: 10 },
      { ...valid, safe: Number.MAX_SAFE_INTEGER + 2 },
      { ...valid, big: 100000000000000000001n },
      { ...valid, decStep: Number.NaN },
      { ...valid, decStep: Number.POSITIVE_INFINITY },
    ];
    for (const bad of badCases) {
      expect(refIs(S.NumericTortureSchema, bad)).toBe(false);
      expect(AOT.isNumericTorture(bad)).toBe(false);
      expect(AOT.decodeNumericTorture(bad).ok).toBe(false);
    }
  });

  test("Valibot vector: nested nullable/undefinable/optional/default, empty tuple, empty strict object, sparse array", () => {
    const valid1 = {
      nullOrUndef: null,
      emptyTuple: [],
      emptyStrictObj: {},
    };
    const r1Ref = refDecode(S.NullishMatrixSchema, valid1);
    const r1Aot = AOT.decodeNullishMatrix(valid1);
    expect(r1Ref.ok).toBe(true);
    expect(r1Aot.ok).toBe(true);
    if (r1Ref.ok && r1Aot.ok) {
      expect(r1Aot.value).toEqual(r1Ref.value);
      expect(r1Aot.value.defaultNull).toBeNull();
    }

    const valid2 = {
      nullOrUndef: undefined,
      optNullable: null,
      defaultNull: "custom",
      emptyTuple: [],
      emptyStrictObj: Object.create(null) as Record<string, never>,
    };
    expect(AOT.decodeNullishMatrix(valid2).ok).toBe(true);
    expect(refDecode(S.NullishMatrixSchema, valid2).ok).toBe(true);

    // Reject explicit undefined on exact optional field `optNullable`
    expect(AOT.decodeNullishMatrix({ ...valid1, optNullable: undefined }).ok).toBe(false);
    // Reject extra key on empty strict object
    expect(AOT.decodeNullishMatrix({ ...valid1, emptyStrictObj: { a: 1 } }).ok).toBe(false);
    // Reject non-empty tuple or array-like object on emptyTuple
    expect(AOT.decodeNullishMatrix({ ...valid1, emptyTuple: [1] }).ok).toBe(false);
    expect(AOT.decodeNullishMatrix({ ...valid1, emptyTuple: { length: 0 } }).ok).toBe(false);
    // Sparse array of length 1 must fail emptyTuple
    const sparse = new Array(1);
    expect(AOT.decodeNullishMatrix({ ...valid1, emptyTuple: sparse }).ok).toBe(false);
  });

  test("ArkType 3 vector: number/boolean/multi-enum tags, flattened unions, key-type splits & deterministic priority", () => {
    // Number tags
    for (const v of [
      { code: 0, ok: true },
      { code: 1, err: "fail" },
      { code: 2, retryAfter: 30 },
    ]) {
      expect(AOT.isNumberTagUnion(v)).toBe(true);
      expect(refIs(S.NumberTagUnionSchema, v)).toBe(true);
      expect(AOT.decodeNumberTagUnion(v).ok).toBe(true);
    }
    expect(AOT.isNumberTagUnion({ code: 3, ok: true })).toBe(false);
    expect(AOT.isNumberTagUnion({ code: "0", ok: true })).toBe(false);

    // Boolean tags
    expect(AOT.isBoolTagUnion({ ok: true, data: "yes" })).toBe(true);
    expect(AOT.isBoolTagUnion({ ok: false, reason: "no" })).toBe(true);
    expect(AOT.isBoolTagUnion({ ok: true, reason: "wrong" })).toBe(false);

    // Multi-enum tags ('a'|'b' vs 'c'|'d')
    expect(AOT.isMultiTagUnion({ kind: "a", alpha: 1 })).toBe(true);
    expect(AOT.isMultiTagUnion({ kind: "b", alpha: 2 })).toBe(true);
    expect(AOT.isMultiTagUnion({ kind: "c", gamma: "hi" })).toBe(true);
    expect(AOT.isMultiTagUnion({ kind: "d", gamma: "yo" })).toBe(true);
    expect(AOT.isMultiTagUnion({ kind: "a", gamma: "mismatch" })).toBe(false);

    // Flattened union with never eliminated & duplicate 'y' folded
    expect(AOT.isNestedFlattenedUnion("x")).toBe(true);
    expect(AOT.isNestedFlattenedUnion("y")).toBe(true);
    expect(AOT.isNestedFlattenedUnion(42)).toBe(true);
    expect(AOT.isNestedFlattenedUnion("z")).toBe(false);

    // Full key-type split (null / array / string / object)
    for (const v of [
      { x: null, n: "null" },
      { x: [1, 2], a: "arr" },
      { x: "hello", s: "str" },
      { x: { k: true }, o: "obj" },
    ]) {
      expect(AOT.isKeyTypeFullUnion(v)).toBe(true);
      expect(refIs(S.KeyTypeFullUnionSchema, v)).toBe(true);
      expect(AOT.decodeKeyTypeFullUnion(v).ok).toBe(true);
    }
    expect(AOT.isKeyTypeFullUnion({ x: null, s: "str" })).toBe(false);

    // Deterministic overlapping branch priority (branch 0 strips `b`)
    const overlapInput = { a: "hi", b: 123 };
    const rRef = refDecode(S.OverlappingPriorityUnionSchema, overlapInput);
    const rAot = AOT.decodeOverlappingPriorityUnion(overlapInput);
    expect(rRef.ok && rAot.ok).toBe(true);
    if (rRef.ok && rAot.ok) {
      expect(rAot.value).toEqual(rRef.value);
      expect(rAot.value).toEqual({ a: "hi" });
    }
  });

  test("TypeBox vector: toJsonSchema -> fromJsonSchema round-trip equivalence", () => {
    const js = toJsonSchema(S.TypiaGeometryExplicitSchema, { side: "wire" });
    const roundTripped = fromJsonSchema(js);

    const samples: [unknown, boolean][] = [
      [{ type: "point", x: 1, y: 2 }, true],
      [{ type: "circle", centroid: { x: 0, y: 0 }, radius: 5 }, true],
      [{ type: "circle", centroid: { x: 0, y: 0 }, radius: 0 }, false],
      [{ type: "unknown", x: 1, y: 2 }, false],
      [{ type: "polyline", points: [] }, false],
    ];
    for (const [sample, expected] of samples) {
      expect(AOT.isTypiaGeometryExplicit(sample)).toBe(expected);
      expect(refIs(roundTripped, sample)).toBe(expected);
    }
  });

  test("Effect Schema vector: codecs lifted through every container + throwing & invalid-output safety", () => {
    const wire = {
      single: "2026-12-26T10:00:00.000Z",
      optCodec: "1234567890123456789012345",
      nullableCodec: "42.5",
      tupleCodec: ["2026-01-01T00:00:00.000Z", "999", "1.25", "2.5"],
      recordCodec: { k1: "10", k2: "-20" },
      unionCodec: "2026-06-15T08:30:00.000Z",
      throwing: "77",
    };

    const refDec = refDecode(S.AllContainerCodecSchema, wire);
    const aotDec = AOT.decodeAllContainerCodec(wire);
    expect(refDec.ok).toBe(true);
    expect(aotDec.ok).toBe(true);
    if (!refDec.ok || !aotDec.ok) return;

    expect(aotDec.value).toEqual(refDec.value);
    expect(aotDec.value.single).toBeInstanceOf(Date);
    expect(aotDec.value.optCodec).toBe(1234567890123456789012345n);
    expect(aotDec.value.nullableCodec).toBe(42.5);
    expect(aotDec.value.tupleCodec[0]).toBeInstanceOf(Date);
    expect(aotDec.value.tupleCodec[1]).toBe(999n);
    expect(aotDec.value.tupleCodec[2]).toBe(1.25);
    expect(aotDec.value.recordCodec.k2).toBe(-20n);
    expect(aotDec.value.unionCodec).toBeInstanceOf(Date);
    expect(aotDec.value.throwing).toBe(77);

    // Round-trip encode!
    const refEnc = refEncode(S.AllContainerCodecSchema, refDec.value);
    const aotEnc = AOT.encodeAllContainerCodec(aotDec.value);
    expect(refEnc.ok && aotEnc.ok).toBe(true);
    if (refEnc.ok && aotEnc.ok) {
      expect<unknown>(aotEnc.value).toEqual(wire);
      expect<unknown>(refEnc.value).toEqual(wire);
    }

    // Stringify direct codec parity!
    expect(JSON.parse(AOT.stringifyAllContainerCodec(aotDec.value))).toEqual(wire);
    expect(AOT.stringifyAllContainerCodec(aotDec.value)).toBe(
      refStringify(S.AllContainerCodecSchema, refDec.value),
    );

    // Throwing decode & domain-violating decode must return { ok: false }, never crash!
    expect(AOT.decodeAllContainerCodec({ ...wire, throwing: "THROW" }).ok).toBe(false);
    expect(refDecode(S.AllContainerCodecSchema, { ...wire, throwing: "THROW" }).ok).toBe(false);
    expect(AOT.decodeAllContainerCodec({ ...wire, throwing: "NEG" }).ok).toBe(false);
    expect(refDecode(S.AllContainerCodecSchema, { ...wire, throwing: "NEG" }).ok).toBe(false);

    // Throwing encode & wire-violating encode must return { ok: false }, never crash!
    expect(AOT.encodeAllContainerCodec({ ...aotDec.value, throwing: 999 }).ok).toBe(false);
    expect(refEncode(S.AllContainerCodecSchema, { ...refDec.value, throwing: 999 }).ok).toBe(false);
    expect(AOT.encodeAllContainerCodec({ ...aotDec.value, throwing: 888 }).ok).toBe(false);
    expect(refEncode(S.AllContainerCodecSchema, { ...refDec.value, throwing: 888 }).ok).toBe(false);

    // Recursive Codec Tree!
    const treeWire = {
      id: "100",
      at: "2026-01-01T00:00:00.000Z",
      children: [
        { id: "200", at: "2026-01-02T00:00:00.000Z", children: [] },
        {
          id: "300",
          at: "2026-01-03T00:00:00.000Z",
          children: [{ id: "400", at: "2026-01-04T00:00:00.000Z", children: [] }],
        },
      ],
    };
    const tDecAot = AOT.decodeRecursiveCodecTree(treeWire);
    const tDecRef = refDecode(S.RecursiveCodecTreeSchema, treeWire);
    expect(tDecAot.ok && tDecRef.ok).toBe(true);
    if (tDecAot.ok && tDecRef.ok) {
      expect(tDecAot.value).toEqual(tDecRef.value);
      const tEncAot = AOT.encodeRecursiveCodecTree(tDecAot.value);
      expect(tEncAot.ok).toBe(true);
      if (tEncAot.ok) expect(tEncAot.value).toEqual(treeWire);
      expect(JSON.parse(AOT.stringifyRecursiveCodecTree(tDecAot.value))).toEqual(treeWire);
    }
  });

  test("Typia vector: 7-shape Geometry ObjectUnionExplicit & ObjectUnionImplicit", () => {
    const pt = { x: 1, y: 2 };
    const explicitShapes = [
      { type: "point", x: 1, y: 2 },
      { type: "line", p1: pt, p2: { x: 3, y: 4 } },
      { type: "triangle", p1: pt, p2: pt, p3: pt },
      { type: "rectangle", p1: pt, p2: pt, p3: pt, p4: pt },
      { type: "polyline", points: [pt, { x: 5, y: 6 }] },
      { type: "polygon", outer: { points: [pt] }, inner: [{ points: [pt] }] },
      { type: "circle", centroid: pt, radius: 10 },
    ] as const;

    for (const shape of explicitShapes) {
      expect(refIs(S.TypiaGeometryExplicitSchema, shape)).toBe(true);
      expect(AOT.isTypiaGeometryExplicit(shape)).toBe(true);
      const d = AOT.decodeTypiaGeometryExplicit(shape);
      expect(d.ok).toBe(true);
      if (d.ok) expect(JSON.parse(AOT.stringifyTypiaGeometryExplicit(d.value))).toEqual(shape);
    }

    const implicitShapes = [
      { x: 1, y: 2 },
      { p1: pt, p2: { x: 3, y: 4 } },
      { p1: pt, p2: pt, p3: pt },
      { p1: pt, p2: pt, p3: pt, p4: pt },
      { points: [pt, { x: 5, y: 6 }] },
      { outer: { points: [pt] }, inner: [] },
      { centroid: pt, radius: 3.5 },
    ] as const;

    for (const shape of implicitShapes) {
      expect(refIs(S.TypiaGeometryImplicitSchema, shape)).toBe(true);
      expect(AOT.isTypiaGeometryImplicit(shape)).toBe(true);
      const d = AOT.decodeTypiaGeometryImplicit(shape);
      expect(d.ok).toBe(true);
      if (d.ok) expect(JSON.parse(AOT.stringifyTypiaGeometryImplicit(d.value))).toEqual(shape);
    }

    // Invalid shapes
    expect(AOT.isTypiaGeometryImplicit({ centroid: pt, radius: 0 })).toBe(false);
    expect(AOT.isTypiaGeometryImplicit({ p1: pt, p2: pt, extra: true })).toBe(false);
    expect(AOT.isTypiaGeometryImplicit({ points: [] })).toBe(false);
  });

  test("Typia vector: ArrayRecursiveUnionExplicit (Filesystem tree with Directory/Image/Text/Zip/Shortcut)", () => {
    const fsTree: S.FsBucket = {
      type: "directory",
      id: 1,
      name: "root",
      path: "/",
      children: [
        {
          type: "file",
          extension: "jpg",
          id: 2,
          name: "pic",
          path: "/pic.jpg",
          width: 1920,
          height: 1080,
          size: 50000,
        },
        {
          type: "file",
          extension: "txt",
          id: 3,
          name: "readme",
          path: "/readme.txt",
          content: 'hello\n"world"',
          size: 13,
        },
        {
          type: "file",
          extension: "zip",
          id: 4,
          name: "archive",
          path: "/a.zip",
          count: 5,
          size: 1200,
        },
        {
          type: "file",
          extension: "lnk",
          id: 5,
          name: "shortcut",
          path: "/s.lnk",
          target: {
            type: "directory",
            id: 6,
            name: "sub",
            path: "/sub",
            children: [],
          },
        },
      ],
    };

    expect(refIs(S.TypiaFsBucketSchema, fsTree)).toBe(true);
    expect(AOT.isTypiaFsBucket(fsTree)).toBe(true);
    const dec = AOT.decodeTypiaFsBucket(fsTree);
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      expect(dec.value).toEqual(fsTree);
      expect(JSON.parse(AOT.stringifyTypiaFsBucket(dec.value))).toEqual(fsTree);
    }

    // Corrupt deep shortcut target
    const badFs = structuredClone(fsTree);
    if (badFs.type === "directory") {
      const lnk = badFs.children[3];
      if (lnk?.type === "file" && lnk.extension === "lnk") {
        (lnk.target as unknown as Record<string, unknown>).type = "corrupt";
      }
    }
    expect(refIs(S.TypiaFsBucketSchema, badFs)).toBe(false);
    expect(AOT.isTypiaFsBucket(badFs)).toBe(false);
  });

  test("Typia vector: empty string key '', quoted/newline/unicode keys & all Object.prototype keys", () => {
    const weird = Object.create(null) as Record<string, unknown>;
    weird[""] = "empty-key-val";
    weird['a"b\\c\nd'] = 7;
    weird["键🔑"] = true;
    weird["__proto__"] = "proto-val";
    weird["constructor"] = "ctor-val";
    weird["toString"] = "toString-val";
    weird["valueOf"] = "valueOf-val";
    weird["hasOwnProperty"] = "hasOwn-val";

    expect(refIs(S.WeirdKeysSchema, weird)).toBe(true);
    expect(AOT.isWeirdKeys(weird)).toBe(true);

    const aotDec = AOT.decodeWeirdKeys(weird);
    const refDec = refDecode(S.WeirdKeysSchema, weird);
    expect(aotDec.ok && refDec.ok).toBe(true);
    if (aotDec.ok && refDec.ok) {
      expect(Object.hasOwn(aotDec.value, "")).toBe(true);
      expect(Object.hasOwn(aotDec.value, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(aotDec.value)).toBe(Object.prototype);
      const aotStr = AOT.stringifyWeirdKeys(aotDec.value);
      const refStr = refStringify(S.WeirdKeysSchema, refDec.value);
      expect(aotStr).toBe(refStr);
      expect(JSON.parse(aotStr)).toEqual(JSON.parse(refStr));
    }
  });
});
