import { describe, expect, test } from "bun:test";
import {
  s,
  type Branded,
  type InferIn,
  type InferOut,
  type JsonValue,
  type Result,
} from "../../src/index.ts";

// Strict structural & modifier-sensitive type equality (distinguishes `any`, `unknown`, `readonly`, optionality)
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

function assertType<T extends true>(_proof?: T): void {}

describe("TypeScript Static Type Inference & Contract Regressions", () => {
  test("primitives, literals, enums, Web binary types, and JsonValue infer exact types", () => {
    const Str = s.string();
    const Num = s.number();
    const Int = s.int();
    const Bool = s.boolean();
    const Big = s.bigint();
    const Dt = s.date();
    const Sym = s.symbol();
    const Nil = s.null();
    const Undef = s.undefined();
    const Nev = s.never();
    const Unk = s.unknown();
    const LitStr = s.literal("ok");
    const LitNum = s.literal(42);
    const LitBool = s.literal(true);
    const LitBig = s.literal(10n);
    const StrEnum = s.enum(["a", "b"] as const);
    const NumEnum = s.enum([1, 2] as const);
    const FileSch = s.file();
    const BlobSch = s.blob();
    const BytesSch = s.uint8Array();
    const JsonSch = s.json();

    assertType<Equal<InferIn<typeof Str>, string>>();
    assertType<Equal<InferOut<typeof Str>, string>>();
    assertType<Equal<InferOut<typeof Num>, number>>();
    assertType<Equal<InferOut<typeof Int>, number>>();
    assertType<Equal<InferOut<typeof Bool>, boolean>>();
    assertType<Equal<InferOut<typeof Big>, bigint>>();
    assertType<Equal<InferOut<typeof Dt>, Date>>();
    assertType<Equal<InferOut<typeof Sym>, symbol>>();
    assertType<Equal<InferOut<typeof Nil>, null>>();
    assertType<Equal<InferOut<typeof Undef>, undefined>>();
    assertType<Equal<InferOut<typeof Nev>, never>>();
    assertType<Equal<InferOut<typeof Unk>, unknown>>();
    assertType<Equal<InferOut<typeof LitStr>, "ok">>();
    assertType<Equal<InferOut<typeof LitNum>, 42>>();
    assertType<Equal<InferOut<typeof LitBool>, true>>();
    assertType<Equal<InferOut<typeof LitBig>, 10n>>();
    assertType<Equal<InferOut<typeof StrEnum>, "a" | "b">>();
    assertType<Equal<InferOut<typeof NumEnum>, 1 | 2>>();
    assertType<Equal<InferIn<typeof FileSch>, File>>();
    assertType<Equal<InferOut<typeof FileSch>, File>>();
    assertType<Equal<InferIn<typeof BlobSch>, Blob>>();
    assertType<Equal<InferOut<typeof BlobSch>, Blob>>();
    assertType<Equal<InferIn<typeof BytesSch>, Uint8Array>>();
    assertType<Equal<InferOut<typeof BytesSch>, Uint8Array>>();
    assertType<Equal<InferIn<typeof JsonSch>, JsonValue>>();
    assertType<Equal<InferOut<typeof JsonSch>, JsonValue>>();

    const negativeChecks = () => {
      // @ts-expect-error -- literal type must not widen to string
      const _badLit: InferOut<typeof LitStr> = "other";
      // @ts-expect-error -- enum type must reject unlisted members
      const _badEnum: InferOut<typeof StrEnum> = "c";
      // @ts-expect-error -- Date is not a valid JsonValue
      JsonSch.encode(new Date());
      // @ts-expect-error -- Blob is not assignable to File
      FileSch.encode(new Blob(["x"]));
      void _badLit;
      void _badEnum;
    };
    expect(typeof negativeChecks).toBe("function");
    expect(Str.is("x")).toBe(true);
    expect(Num.is(1.5)).toBe(true);
    expect(Int.is(1)).toBe(true);
    expect(Bool.is(true)).toBe(true);
    expect(Big.is(1n)).toBe(true);
    expect(Dt.is(new Date())).toBe(true);
    expect(Sym.is(Symbol("x"))).toBe(true);
    expect(Nil.is(null)).toBe(true);
    expect(Undef.is(undefined)).toBe(true);
    expect(Nev.is(1)).toBe(false);
    expect(Unk.is(1)).toBe(true);
    expect(LitStr.is("ok")).toBe(true);
    expect(LitNum.is(42)).toBe(true);
    expect(LitBool.is(true)).toBe(true);
    expect(LitBig.is(10n)).toBe(true);
    expect(StrEnum.is("a")).toBe(true);
    expect(NumEnum.is(1)).toBe(true);
    expect(BlobSch.is(new Blob(["a"]))).toBe(true);
    expect(BytesSch.is(new Uint8Array([1]))).toBe(true);
    expect(JsonSch.is({ k: [1, true, null, "x"] })).toBe(true);
  });

  test("modifiers split InferIn vs InferOut (optional, nullable, nullish, default, catch, readonly, brand)", () => {
    const Profile = s.object({
      id: s.string().brand<"UserId">(),
      nick: s.string().optional(),
      bio: s.string().nullable(),
      tag: s.string().undefinable(),
      note: s.string().nullish(),
      role: s.enum(["admin", "member"] as const).default("member"),
      score: s.int().catch(0),
      tags: s.array(s.string()).readonly(),
    });
    const RoProfile = Profile.readonly();

    type In = InferIn<typeof Profile>;
    type Out = InferOut<typeof Profile>;

    assertType<Equal<Out["id"], Branded<string, "UserId">>>();
    assertType<Equal<Out["nick"], string | undefined>>();
    assertType<Equal<Out["bio"], string | null>>();
    assertType<Equal<Out["tag"], string | undefined>>();
    assertType<Equal<Out["note"], string | null | undefined>>();
    // default makes field optional on wire (InferIn) and required non-undefined on domain (InferOut)
    assertType<Equal<In["role"], "admin" | "member" | undefined>>();
    assertType<Equal<Out["role"], "admin" | "member">>();
    // catch accepts unknown on wire, produces exact T on domain
    assertType<Equal<In["score"], unknown>>();
    assertType<Equal<Out["score"], number>>();
    assertType<Equal<Out["tags"], readonly string[]>>();

    // Input with omitted defaulted/optional keys must typecheck cleanly
    const wireSample: In = {
      id: "u_1",
      bio: null,
      tag: undefined,
      note: null,
      score: "bad-input-caught",
      tags: ["a"],
    };
    const decoded = Profile.parse(wireSample);
    assertType<Equal<typeof decoded, Out>>();
    expect(decoded.role).toBe("member");
    expect(decoded.score).toBe(0);

    const roDecoded = RoProfile.parse(wireSample);
    const negativeChecks = () => {
      // @ts-expect-error -- plain string cannot satisfy branded UserId
      const _brand: Out["id"] = "plain";
      // @ts-expect-error -- readonly array cannot be mutated
      decoded.tags[0] = "x";
      // @ts-expect-error -- readonly object property cannot be reassigned
      roDecoded.bio = "changed";
      // @ts-expect-error -- defaulted field is required on InferOut
      const _missingRole: Out = { ...decoded, role: undefined };
      void _brand;
      void _missingRole;
    };
    expect(typeof negativeChecks).toBe("function");
  });

  test("object derivations (.pick/.omit/.partial/.strict/.passthrough/.strip/.extend/.merge) and collections preserve exact types", () => {
    const Base = s.object({
      id: s.int(),
      name: s.string(),
      active: s.boolean().optional(),
    });
    const Picked = Base.pick(["id", "name"]);
    const Omitted = Base.omit(["active"]);
    const PartialObj = Base.partial();
    const StrictObj = Base.strict();
    const PassthroughObj = Base.passthrough();
    const StripObj = Base.strip();
    const Extended = Base.extend({ role: s.literal("user") });
    const Merged = Picked.merge(s.object({ extra: s.number() }));

    assertType<Equal<InferOut<typeof Picked>, { id: number; name: string }>>();
    assertType<Equal<InferOut<typeof Omitted>, { id: number; name: string }>>();
    assertType<
      Equal<InferOut<typeof PartialObj>, { id?: number; name?: string; active?: boolean }>
    >();
    assertType<Equal<InferOut<typeof StrictObj>, { id: number; name: string; active?: boolean }>>();
    assertType<
      Equal<InferOut<typeof PassthroughObj>, { id: number; name: string; active?: boolean }>
    >();
    assertType<Equal<InferOut<typeof StripObj>, { id: number; name: string; active?: boolean }>>();
    assertType<
      Equal<InferOut<typeof Extended>, { id: number; name: string; active?: boolean; role: "user" }>
    >();
    assertType<Equal<InferOut<typeof Merged>, { id: number; name: string; extra: number }>>();

    const FixedTuple = s.tuple([s.string(), s.int()]);
    const RestTuple = s.tuple([s.string()], s.boolean());
    const StrRec = s.record(s.string(), s.int());
    const EnumRec = s.record(s.enum(["x", "y"] as const), s.int());
    const MapSch = s.map(s.string(), s.int());
    const SetSch = s.set(s.string());
    const XorSch = s.xor([s.object({ a: s.int() }), s.object({ b: s.string() })]);
    const WhenBoth = s.when(s.string(), { then: s.string(), else: s.int() });
    const WhenThenOnly = s.when(s.string(), { then: s.string() });
    const Tpl = s.templateLiteral(["user_", s.int(), "_", s.enum(["a", "b"] as const)]);

    assertType<Equal<InferOut<typeof FixedTuple>, readonly [string, number]>>();
    assertType<Equal<InferOut<typeof RestTuple>, [string, ...boolean[]]>>();
    assertType<Equal<InferOut<typeof StrRec>, Record<string, number>>>();
    assertType<Equal<InferOut<typeof EnumRec>, Partial<Record<"x" | "y", number>>>>();
    assertType<Equal<InferOut<typeof MapSch>, Map<string, number>>>();
    assertType<Equal<InferOut<typeof SetSch>, Set<string>>>();
    assertType<Equal<InferOut<typeof XorSch>, { a: number } | { b: string }>>();
    assertType<Equal<InferOut<typeof WhenBoth>, string | number>>();
    assertType<Equal<InferOut<typeof WhenThenOnly>, unknown>>();
    assertType<Equal<InferOut<typeof Tpl>, `user_${number}_a` | `user_${number}_b`>>();

    const negativeChecks = () => {
      // @ts-expect-error -- omitted key must not exist on InferOut
      const _x: InferOut<typeof Omitted> = { id: 1, name: "a", active: true };
      // @ts-expect-error -- template literal must reject mismatched prefix
      const _badTpl: InferOut<typeof Tpl> = "admin_1_a";
      // @ts-expect-error -- tuple length mismatch
      const _badTup: InferOut<typeof FixedTuple> = ["a"];
      // @ts-expect-error -- non-string schema cannot call string-only .trim()
      s.int().trim();
      void _x;
      void _badTpl;
      void _badTup;
    };
    expect(typeof negativeChecks).toBe("function");
    expect(Picked.is({ id: 1, name: "n" })).toBe(true);
    expect(Omitted.is({ id: 1, name: "n" })).toBe(true);
    expect(PartialObj.is({})).toBe(true);
    expect(StrictObj.is({ id: 1, name: "n", active: true })).toBe(true);
    expect(PassthroughObj.is({ id: 1, name: "n" })).toBe(true);
    expect(StripObj.is({ id: 1, name: "n" })).toBe(true);
    expect(Extended.is({ id: 1, name: "n", role: "user" })).toBe(true);
    expect(Merged.is({ id: 1, name: "n", extra: 2 })).toBe(true);
    expect(FixedTuple.is(["a", 1])).toBe(true);
    expect(RestTuple.is(["a", true])).toBe(true);
    expect(StrRec.is({ k: 1 })).toBe(true);
    expect(EnumRec.is({ x: 1 })).toBe(true);
    expect(MapSch.is(new Map([["k", 1]]))).toBe(true);
    expect(SetSch.is(new Set(["a"]))).toBe(true);
    expect(XorSch.is({ a: 1 })).toBe(true);
    expect(WhenBoth.is("s")).toBe(true);
    expect(WhenThenOnly.is("s")).toBe(true);
    expect(Tpl.is("user_7_a")).toBe(true);
  });

  test("codecs, coercions, one-way transforms, and s.compile() granular method contracts", () => {
    const IntStr = s.codec.intString();
    const IsoDt = s.codec.isoDateTime();
    const BigStr = s.codec.bigintString();
    const JsonObj = s.codec.jsonString(s.object({ n: s.int() }));
    const StrBool = s.codec.stringBool();
    const CoerceInt = s.coerce.int();
    const CoerceDate = s.coerce.date();
    const OneWay = s.string().transform(s.int(), (str) => str.length);

    assertType<Equal<InferIn<typeof IntStr>, string>>();
    assertType<Equal<InferOut<typeof IntStr>, number>>();
    assertType<Equal<InferIn<typeof IsoDt>, string>>();
    assertType<Equal<InferOut<typeof IsoDt>, Date>>();
    assertType<Equal<InferIn<typeof BigStr>, string>>();
    assertType<Equal<InferOut<typeof BigStr>, bigint>>();
    assertType<Equal<InferIn<typeof JsonObj>, string>>();
    assertType<Equal<InferOut<typeof JsonObj>, { n: number }>>();
    assertType<Equal<InferIn<typeof StrBool>, string | boolean>>();
    assertType<Equal<InferOut<typeof StrBool>, boolean>>();
    assertType<Equal<InferIn<typeof CoerceInt>, number | string>>();
    assertType<Equal<InferOut<typeof CoerceInt>, number>>();
    assertType<Equal<InferIn<typeof CoerceDate>, Date | string | number>>();
    assertType<Equal<InferOut<typeof CoerceDate>, Date>>();
    assertType<Equal<InferIn<typeof OneWay>, string>>();
    assertType<Equal<InferOut<typeof OneWay>, number>>();

    // Full vs granular s.compile() method selection
    const FullPlan = s.compile(JsonObj);
    const GuardDecodeOnly = s.compile(JsonObj, { methods: ["is", "decode"] });
    const ParseOnly = s.compile(JsonObj, { methods: ["parse"] });
    const JsonSchemaPlan = s.compile(JsonObj, { methods: ["is"], jsonSchema: true });
    const OneWayPlan = s.compile(OneWay);

    assertType<Equal<ReturnType<typeof FullPlan.decode>, Result<{ n: number }>>>();
    assertType<Equal<ReturnType<typeof FullPlan.encode>, Result<string>>>();
    assertType<Equal<ReturnType<typeof GuardDecodeOnly.decode>, Result<{ n: number }>>>();
    // parse implies decode + ~standard
    assertType<Equal<ReturnType<typeof ParseOnly.parse>, { n: number }>>();
    assertType<Equal<ReturnType<typeof ParseOnly.decode>, Result<{ n: number }>>>();
    // jsonSchema: true implies decode + Standard JSON Schema
    assertType<Equal<ReturnType<typeof JsonSchemaPlan.decode>, Result<{ n: number }>>>();
    assertType<Equal<typeof OneWayPlan.encode, undefined>>();

    const negativeChecks = () => {
      // @ts-expect-error -- intString encode takes number, not string
      IntStr.encode("42");
      // @ts-expect-error -- jsonString encode takes domain object, not raw JSON string
      JsonObj.encode('{"n":1}');
      // @ts-expect-error -- encode was not selected in methods: ["is", "decode"]
      void GuardDecodeOnly.encode;
      // @ts-expect-error -- stringify was not selected in methods: ["is", "decode"]
      void GuardDecodeOnly.stringify;
      // @ts-expect-error -- one-way transform plan has encode: undefined (not callable)
      OneWayPlan.encode(3);
    };
    expect(typeof negativeChecks).toBe("function");

    expect(IntStr.decode("42")).toEqual({ ok: true, value: 42 });
    expect(IsoDt.decode("2026-01-01T00:00:00.000Z").ok).toBe(true);
    expect(BigStr.decode("99")).toEqual({ ok: true, value: 99n });
    expect(StrBool.decode("true")).toEqual({ ok: true, value: true });
    expect(CoerceInt.decode("7")).toEqual({ ok: true, value: 7 });
    expect(CoerceDate.decode("2026-01-01T00:00:00.000Z").ok).toBe(true);
    expect(ParseOnly.parse('{"n":3}')).toEqual({ n: 3 });
    const decoded = FullPlan.decode('{"n":7}');
    expect(decoded).toEqual({ ok: true, value: { n: 7 } });
    expect(FullPlan.encode({ n: 7 })).toEqual({ ok: true, value: '{"n":7}' });
    expect(OneWayPlan.decode("hello")).toEqual({ ok: true, value: 5 });
    expect(OneWayPlan.encode).toBeUndefined();
    expect(JsonSchemaPlan["~standard"].jsonSchema.input({ target: "draft-2020-12" })).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "string",
    });
    expect(JsonSchemaPlan["~standard"].jsonSchema.output({ target: "draft-2020-12" })).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
    });
  });
});
