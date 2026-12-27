import { s, type Schema } from "../../src/index.ts";

// 1. Stateful RegExp (/g and /y flag stripping regression)
export const GlobalRegexSchema = s.object({
  g: s.string({ pattern: /^abc\d+$/g }),
  y: s.string({ pattern: /^xyz[a-z]+$/y }),
});

// 2. Number & BigInt torture schema (multipleOf decimals/huge, safeInt, exclusive bounds)
export const NumericTortureSchema = s.object({
  decStep: s.number({ multipleOf: 0.1 }),
  quarterStep: s.number({ multipleOf: 0.25 }),
  intStep: s.number({ multipleOf: 1 }),
  hugeEven: s.number({ multipleOf: 2 }),
  openInterval: s.number({ exclusiveMin: -10, exclusiveMax: 10 }),
  safe: s.number({ safeInt: true }),
  big: s.bigint({ min: -100000000000000000000n, max: 100000000000000000000n }),
});

// 3. Nested Nullable / Undefinable / Optional / Default combinations + Empty Tuple + Empty Strict Object
export const NullishMatrixSchema = s.object({
  nullOrUndef: s.string().undefinable().nullable(),
  optNullable: s.number({ int: true }).nullable().optional(),
  defaultNull: s.string().nullable().default(null),
  emptyTuple: s.tuple([]),
  emptyStrictObj: s.object({}, { extraKeys: "reject" }),
});

// 4. Advanced Unions (number/boolean/enum tags, nested union flattening, never elimination, overlapping priority)
export const NumberTagUnionSchema = s.union([
  s.object({ code: s.literal(0), ok: s.boolean() }),
  s.object({ code: s.literal(1), err: s.string() }),
  s.object({ code: s.literal(2), retryAfter: s.number({ int: true, min: 0 }) }),
]);

export const BoolTagUnionSchema = s.union([
  s.object({ ok: s.literal(true), data: s.string() }),
  s.object({ ok: s.literal(false), reason: s.string() }),
]);

export const MultiTagUnionSchema = s.union([
  s.object({ kind: s.enum(["a", "b"]), alpha: s.number() }),
  s.object({ kind: s.enum(["c", "d"]), gamma: s.string() }),
]);

export const NestedFlattenedUnionSchema = s.union([
  s.never(),
  s.union([s.literal("x"), s.literal("y")]),
  s.union([s.literal("y"), s.number({ int: true })]),
]);

export const KeyTypeFullUnionSchema = s.union([
  s.object({ x: s.null(), n: s.literal("null") }),
  s.object({ x: s.array(s.number()), a: s.literal("arr") }),
  s.object({ x: s.string(), s: s.literal("str") }),
  s.object({ x: s.object({ k: s.boolean() }), o: s.literal("obj") }),
]);

export const OverlappingPriorityUnionSchema = s.union([
  s.object({ a: s.string() }, { extraKeys: "strip" }),
  s.object({ a: s.string(), b: s.number() }, { extraKeys: "strip" }),
]);

// 5. Effect Schema All-Container Codec Lifting + Throwing & Invalid-Output Codecs
const ThrowingCodec = s.codec({
  name: "ThrowingCodec",
  wire: s.string(),
  domain: s.number({ int: true, min: 0 }),
  decode: (w) => {
    if (w === "THROW") throw new Error("boom-decode");
    if (w === "NEG") return -5; // violates domain min: 0!
    return Number(w);
  },
  encode: (d) => {
    if (d === 999) throw new Error("boom-encode");
    if (d === 888) return 123 as unknown as string; // violates wire string!
    return String(d);
  },
});

export interface CodecTreeNode {
  readonly id: bigint;
  readonly at: Date;
  readonly children: CodecTreeNode[];
}

export interface CodecTreeWire {
  readonly id: string;
  readonly at: string;
  readonly children: CodecTreeWire[];
}

export const RecursiveCodecTreeSchema: Schema<CodecTreeNode, CodecTreeWire> = s.recursive<
  CodecTreeNode,
  CodecTreeWire
>(
  (self) =>
    s.object({
      id: s.codec.bigintString(),
      at: s.codec.isoDateTime(),
      children: s.array(self),
    }),
  "CodecTreeNode",
);

export const AllContainerCodecSchema = s.object({
  single: s.codec.isoDateTime(),
  optCodec: s.codec.bigintString().optional(),
  nullableCodec: s.codec.numberString().nullable(),
  tupleCodec: s.tuple([s.codec.isoDateTime(), s.codec.bigintString()], s.codec.numberString()),
  recordCodec: s.record(s.string({ min: 1 }), s.codec.bigintString()),
  unionCodec: s.union([s.codec.isoDateTime(), s.codec.bigintString()]),
  throwing: ThrowingCodec,
});

// 6. Typia Geometry ObjectUnionExplicit & ObjectUnionImplicit (7 shapes!)
const Point = s.object({ x: s.number(), y: s.number() });
const Line = s.object({ p1: Point, p2: Point });
const Triangle = s.object({ p1: Point, p2: Point, p3: Point });
const Rectangle = s.object({ p1: Point, p2: Point, p3: Point, p4: Point });
const Polyline = s.object({ points: s.array(Point, { min: 1 }) });
const Polygon = s.object({ outer: Polyline, inner: s.array(Polyline) });
const Circle = s.object({ centroid: Point, radius: s.number({ exclusiveMin: 0 }) });

export const TypiaGeometryExplicitSchema = s.union([
  s.object({ type: s.literal("point") }).merge(Point),
  s.object({ type: s.literal("line") }).merge(Line),
  s.object({ type: s.literal("triangle") }).merge(Triangle),
  s.object({ type: s.literal("rectangle") }).merge(Rectangle),
  s.object({ type: s.literal("polyline") }).merge(Polyline),
  s.object({ type: s.literal("polygon") }).merge(Polygon),
  s.object({ type: s.literal("circle") }).merge(Circle),
]);

// Implicit geometry union with reject extraKeys so shapes are structurally distinct!
export const TypiaGeometryImplicitSchema = s.union([
  s.object({ x: s.number(), y: s.number() }, { extraKeys: "reject" }),
  s.object({ p1: Point, p2: Point }, { extraKeys: "reject" }),
  s.object({ p1: Point, p2: Point, p3: Point }, { extraKeys: "reject" }),
  s.object({ p1: Point, p2: Point, p3: Point, p4: Point }, { extraKeys: "reject" }),
  s.object({ points: s.array(Point, { min: 1 }) }, { extraKeys: "reject" }),
  s.object({ outer: Polyline, inner: s.array(Polyline) }, { extraKeys: "reject" }),
  s.object({ centroid: Point, radius: s.number({ exclusiveMin: 0 }) }, { extraKeys: "reject" }),
]);

// 7. Typia ArrayRecursiveUnionExplicit (Filesystem Tree: Directory | Image | Text | Zip | Shortcut)
export type FsBucket =
  | {
      readonly type: "directory";
      readonly id: number;
      readonly name: string;
      readonly path: string;
      readonly children: FsBucket[];
    }
  | {
      readonly type: "file";
      readonly extension: "jpg";
      readonly id: number;
      readonly name: string;
      readonly path: string;
      readonly width: number;
      readonly height: number;
      readonly size: number;
    }
  | {
      readonly type: "file";
      readonly extension: "txt";
      readonly id: number;
      readonly name: string;
      readonly path: string;
      readonly content: string;
      readonly size: number;
    }
  | {
      readonly type: "file";
      readonly extension: "zip";
      readonly id: number;
      readonly name: string;
      readonly path: string;
      readonly count: number;
      readonly size: number;
    }
  | {
      readonly type: "file";
      readonly extension: "lnk";
      readonly id: number;
      readonly name: string;
      readonly path: string;
      readonly target: FsBucket;
    };

export const TypiaFsBucketSchema: Schema<FsBucket> = s.recursive<FsBucket>(
  (self) =>
    s.union([
      s.object({
        type: s.literal("directory"),
        id: s.number({ int: true }),
        name: s.string(),
        path: s.string(),
        children: s.array(self),
      }),
      s.object({
        type: s.literal("file"),
        extension: s.literal("jpg"),
        id: s.number({ int: true }),
        name: s.string(),
        path: s.string(),
        width: s.number({ int: true, min: 1 }),
        height: s.number({ int: true, min: 1 }),
        size: s.number({ int: true, min: 0 }),
      }),
      s.object({
        type: s.literal("file"),
        extension: s.literal("txt"),
        id: s.number({ int: true }),
        name: s.string(),
        path: s.string(),
        content: s.string(),
        size: s.number({ int: true, min: 0 }),
      }),
      s.object({
        type: s.literal("file"),
        extension: s.literal("zip"),
        id: s.number({ int: true }),
        name: s.string(),
        path: s.string(),
        count: s.number({ int: true, min: 0 }),
        size: s.number({ int: true, min: 0 }),
      }),
      s.object({
        type: s.literal("file"),
        extension: s.literal("lnk"),
        id: s.number({ int: true }),
        name: s.string(),
        path: s.string(),
        target: self,
      }),
    ]),
  "FsBucket",
);

// 8. Empty key "", quotes/newlines/unicode keys + prototype keys
export const WeirdKeysSchema = s.object({
  "": s.string(),
  'a"b\\c\nd': s.number({ int: true }),
  "键🔑": s.boolean(),
  ["__proto__"]: s.string(),
  constructor: s.string(),
  toString: s.string(),
  valueOf: s.string(),
  hasOwnProperty: s.string(),
});
