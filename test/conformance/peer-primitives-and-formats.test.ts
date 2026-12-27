import { describe, expect, test } from "bun:test";
import { s, type AnySchema, type EncodableSchema, type Result } from "../../src/index.ts";
import { compileAndLoadAot } from "./property-support.ts";

type ExecSchema = AnySchema & {
  readonly is: (v: unknown) => boolean;
  readonly decode: (v: unknown) => Result<unknown>;
  readonly encode?: ((v: never) => Result<unknown>) | undefined;
  readonly stringify: (v: never) => string;
};

describe("Peer-Library Conformance: JS Traps, All 18 Formats, Immutability & Coercions (Ref === AOT)", () => {
  test("Category 1: rejects boxed primitives and enforces special number, int32/uint32, Date & BigInt boundaries", async () => {
    const Str = s.string();
    const Num = s.number();
    const NonFiniteNum = s.number({ finite: false });
    const OpenZero = s.number({ exclusiveMin: 0, exclusiveMax: 1 });
    const ClosedZero = s.number({ min: 0, max: 0 });
    const Int = s.int();
    const SafeInt = s.safeInt();
    const Int32 = s.int32();
    const Uint32 = s.uint32();
    const PosInt = s.positiveInt();
    const NonNegInt = s.nonNegativeInt();
    const Bool = s.boolean();
    const Big = s.bigint({ min: -10n, max: 10n });
    const Sym = s.symbol();
    const LitZero = s.literal(0);
    const LitNegZero = s.literal(-0);
    const EnumZero = s.enum([0, "a"]);
    const BoundedDate = s.date({
      min: new Date("0000-01-01T00:00:00.000Z"),
      max: new Date("9999-12-31T23:59:59.999Z"),
    });
    const IsoDate = s.codec.isoDate();
    const IsoDateTime = s.codec.isoDateTime();

    const schemas: Record<string, ExecSchema> = {
      Str,
      Num,
      NonFiniteNum,
      OpenZero,
      ClosedZero,
      Int,
      SafeInt,
      Int32,
      Uint32,
      PosInt,
      NonNegInt,
      Bool,
      Big,
      Sym,
      LitZero,
      LitNegZero,
      EnumZero,
      BoundedDate,
      IsoDate,
      IsoDateTime,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      // Boxed primitives MUST be rejected everywhere
      const boxedStr = new String("abc");
      const boxedNum = new Number(0);
      const boxedBool = new Boolean(true);
      const boxedBig: unknown = Object(0n);
      const boxedSym: unknown = Object(Symbol("s"));

      const matrix: Record<string, readonly [unknown, boolean][]> = {
        Str: [
          ["abc", true],
          ["", true],
          [boxedStr, false],
          [123, false],
        ],
        Num: [
          [0, true],
          [-0, true],
          [Number.MIN_VALUE, true],
          [Number.EPSILON, true],
          [Number.MAX_VALUE, true],
          [Number.NaN, false],
          [Number.POSITIVE_INFINITY, false],
          [Number.NEGATIVE_INFINITY, false],
          [boxedNum, false],
        ],
        NonFiniteNum: [
          [Number.POSITIVE_INFINITY, true],
          [Number.NEGATIVE_INFINITY, true],
          [0, true],
          [Number.NaN, false],
          [boxedNum, false],
        ],
        OpenZero: [
          [Number.MIN_VALUE, true],
          [0.5, true],
          [0, false],
          [-0, false],
          [1, false],
        ],
        ClosedZero: [
          [0, true],
          [-0, true],
          [Number.MIN_VALUE, false],
          [-Number.MIN_VALUE, false],
        ],
        Int: [
          [0, true],
          [-0, true],
          [Number.MAX_SAFE_INTEGER, true],
          [Number.MAX_SAFE_INTEGER + 1, true], // 2^53 is an integer, though unsafe
          [1.5, false],
          [Number.POSITIVE_INFINITY, false],
          [Number.NaN, false],
        ],
        SafeInt: [
          [Number.MAX_SAFE_INTEGER, true],
          [Number.MIN_SAFE_INTEGER, true],
          [Number.MAX_SAFE_INTEGER + 1, false],
          [Number.MIN_SAFE_INTEGER - 1, false],
          [1.1, false],
        ],
        Int32: [
          [-2147483648, true],
          [2147483647, true],
          [-2147483649, false],
          [2147483648, false],
          [0.5, false],
        ],
        Uint32: [
          [0, true],
          [-0, true],
          [4294967295, true],
          [-1, false],
          [4294967296, false],
        ],
        PosInt: [
          [1, true],
          [0, false],
          [-0, false],
          [-1, false],
        ],
        NonNegInt: [
          [0, true],
          [-0, true],
          [1, true],
          [-1, false],
        ],
        Bool: [
          [true, true],
          [false, true],
          [boxedBool, false],
          [0, false],
          [1, false],
        ],
        Big: [
          [-10n, true],
          [0n, true],
          [10n, true],
          [-11n, false],
          [11n, false],
          [boxedBig, false],
          [0, false],
        ],
        Sym: [
          [Symbol("local"), true],
          [Symbol.for("global"), true],
          [boxedSym, false],
          ["sym", false],
        ],
        LitZero: [
          [0, true],
          [-0, true], // JS === treats -0 === 0
          [boxedNum, false],
          ["0", false],
        ],
        LitNegZero: [
          [0, true],
          [-0, true],
        ],
        EnumZero: [
          [0, true],
          [-0, true],
          ["a", true],
          [boxedNum, false],
          [boxedStr, false],
        ],
        BoundedDate: [
          [new Date(0), true],
          [new Date(-1), true],
          [new Date("0000-01-01T00:00:00.000Z"), true],
          [new Date("9999-12-31T23:59:59.999Z"), true],
          [new Date(Number.NaN), false],
          [new Date(-62167219200001), false], // year -000001
          [new Date(253402300800000), false], // year +010000
          [0, false],
        ],
      };

      for (const [name, entries] of Object.entries(matrix)) {
        const schema = schemas[name]!;
        const aotIs = mod[`is${name}`] as (v: unknown) => boolean;
        const aotDec = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        for (const [val, ok] of entries) {
          expect(schema.is(val)).toBe(ok);
          expect(aotIs(val)).toBe(ok);
          const rd = schema.decode(val);
          const ad = aotDec(val);
          expect(rd.ok).toBe(ok);
          expect(ad).toEqual(rd);
        }
      }

      // stringify(-0) === "0" and non-finite numbers stringify to "null" like JSON.stringify
      expect(Num.stringify(-0)).toBe("0");
      expect((mod.stringifyNum as (v: number) => string)(-0)).toBe("0");
      expect(NonFiniteNum.stringify(Number.POSITIVE_INFINITY)).toBe("null");
      expect((mod.stringifyNonFiniteNum as (v: number) => string)(Number.POSITIVE_INFINITY)).toBe(
        "null",
      );

      // isoDate / isoDateTime reject years outside 0000..9999 on encode
      const year10000 = new Date(253402300800000);
      const yearNeg1 = new Date(-62167219200001);
      for (const badDate of [year10000, yearNeg1, new Date(Number.NaN)]) {
        expect(IsoDate.encode(badDate).ok).toBe(false);
        expect((mod.encodeIsoDate as (v: Date) => Result<unknown>)(badDate).ok).toBe(false);
        expect(IsoDateTime.encode(badDate).ok).toBe(false);
        expect((mod.encodeIsoDateTime as (v: Date) => Result<unknown>)(badDate).ok).toBe(false);
      }
    } finally {
      await cleanup();
    }
  });

  test("Category 2: all 18 string formats adversarial matrix, non-UTC leap seconds, Unicode & regex metacharacters", async () => {
    const Url = s.url();
    const Uuid = s.uuid();
    const Ipv4 = s.ipv4();
    const Ipv6 = s.ipv6();
    const Ulid = s.ulid();
    const Base64 = s.base64();
    const Base64Url = s.base64url();
    const Jwt = s.jwt();
    const Cuid2 = s.cuid2();
    const Nanoid = s.nanoid();
    const HexColor = s.hexColor();
    const Mac = s.mac();
    const E164 = s.e164();
    const AsciiId = s.asciiId();
    const IsoDate = s.isoDate();
    const IsoDateTime = s.isoDateTime();
    const IsoTime = s.isoTime();
    const Email = s.email();
    const MetaChars = s.string({ startsWith: "^(a+)", includes: "$[0-9]*?", endsWith: "\\.|" });
    const TrimUpperBound = s
      .string()
      .trim()
      .toUpperCase()
      .transform(s.string({ max: 2 }), (x) => x);
    const EmojiLen = s.string({ length: 2 });
    const UrlTpl = s.templateLiteral(["url=", s.url()]);

    const schemas: Record<string, ExecSchema> = {
      Url,
      UrlTpl,
      Uuid,
      Ipv4,
      Ipv6,
      Ulid,
      Base64,
      Base64Url,
      Jwt,
      Cuid2,
      Nanoid,
      HexColor,
      Mac,
      E164,
      AsciiId,
      IsoDate,
      IsoDateTime,
      IsoTime,
      Email,
      MetaChars,
      TrimUpperBound,
      EmojiLen,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      const cases: Record<string, readonly [string, boolean][]> = {
        Url: [
          ["https://example.com:8443/a/b?x=1&y=2#top", true],
          ["http://[::1]:3000/health", true],
          ["http://a", true],
          ["http://localhost", true],
          ["HTTP://EXAMPLE.COM/path", true],
          ["http://user:pass@host", true],
          ["http://127.0.0.1:0", true],
          ["https://bücher.example/straße", true],
          ["http://example.com?", true],
          ["http://example.com#", true],
          ["http://example.com:99999", false], // invalid port > 65535
          ["http://[::1", false], // unclosed IPv6 bracket
          ["http:///foo", false], // empty authority
          ["http://\\foo", false], // backslash authority
          ["http://example.com\\@evil.com", false], // mid-URL backslash host confusion
          ["http://user:\\@foo", false], // mid-URL backslash in userinfo
          ["http://example.com\\foo", false], // raw backslash before path
          ["http://example.com/a\\b", false], // raw backslash in path
          ["http://user@", false], // empty host after userinfo
          ["http://@", false], // empty userinfo and host
          ["http://:80", false], // empty host with port
          [" https://example.com ", false], // padded whitespace
          ["javascript:alert(1)", false],
          ["data:text/html,<script>alert(1)</script>", false],
          ["file:///etc/passwd", false],
          ["ftp://files.example.com", false],
          ["http://", false],
          ["https://example.com\r\nX-Injected: 1", false],
          ["https://example.com\n", false],
          ["https://example.com/\x00", false],
          ["https://example.com/\x1f", false],
          ["https://example.com/\x7f", false],
          ["https://example.com/a\tb", false],
        ],
        UrlTpl: [
          ["url=https://example.com/ok", true],
          ["url=http://a", true],
          ["url=http://example.com:99999", false],
          ["url=http://example.com\\@evil.com", false],
          ["url=https://example.com/\x00", false],
        ],
        Uuid: [
          ["00000000-0000-0000-0000-000000000000", true],
          ["550E8400-E29B-41D4-A716-446655440000", true],
          ["550e8400-e29b-41d4-a716-446655440000\n", false],
          ["550e8400-e29b-41d4-a716-44665544000g", false],
          ["550e8400e29b41d4a716446655440000", false],
        ],
        Ipv4: [
          ["0.0.0.0", true],
          ["255.255.255.255", true],
          ["01.02.03.04", false], // leading zeros rejected
          ["256.0.0.1", false],
          ["1.2.3", false],
          ["1.2.3.4.5", false],
          ["127.0.0.1\n", false],
          ["127.0.0.1 ", false],
        ],
        Ipv6: [
          ["::", true],
          ["::1", true],
          ["2001:db8::1", true],
          ["::ffff:192.0.2.128", true],
          ["2001::db8::1", false],
          ["fe80::1%eth0", false],
          [":::", false],
          ["1:2:3:4:5:6:7:8:9", false],
          ["::1\n", false],
        ],
        Ulid: [
          ["01ARZ3NDEKTSV4RRFFQ69G5FAV", true],
          ["7ZZZZZZZZZZZZZZZZZZZZZZZZZ", true],
          ["80000000000000000000000000", false], // first char > 7 overflows 48-bit timestamp
          ["01ARZ3NDEKTSV4RRFFQ69G5FAI", false], // I excluded in Crockford base32
          ["01ARZ3NDEKTSV4RRFFQ69G5FAL", false], // L excluded
          ["01ARZ3NDEKTSV4RRFFQ69G5FAO", false], // O excluded
          ["01ARZ3NDEKTSV4RRFFQ69G5FAU", false], // U excluded
        ],
        Base64: [
          ["", true],
          ["SGVsbG8=", true],
          ["SGVsbG8hIQ==", true],
          ["SGVsbG8===", false],
          ["SGVsb", false], // length % 4 === 1
          ["SGVs\nbG8=", false],
        ],
        Base64Url: [
          ["", true],
          ["SGVsbG8-_w", true],
          ["SGVsbG8-_", false], // length 9 (4k + 1) is invalid base64url
          ["SGVsbG8+", false],
          ["SGVsbG8/", false],
          ["SGVsbG8=", false],
        ],
        Jwt: [
          ["aaa.bbb.ccc", true],
          ["aaa.bbb", false],
          ["aaa.bbb.ccc.ddd", false],
          ["aaa..ccc", false],
        ],
        Cuid2: [
          ["a12345678901234567890123", true],
          ["1a2345678901234567890123", false],
          ["A12345678901234567890123", false],
        ],
        Nanoid: [
          ["V1StGXR8_Z5jdHi6B-myT", true],
          ["V1StGXR8_Z5jdHi6B-my", false],
          ["V1StGXR8_Z5jdHi6B-myTT", false],
        ],
        HexColor: [
          ["#fff", true],
          ["#ffff", true],
          ["#a1b2c3", true],
          ["#a1b2c3d4", true],
          ["#12", false],
          ["#12345", false],
          ["#1234567", false],
          ["#gggggg", false],
        ],
        Mac: [
          ["aa:bb:cc:dd:ee:ff", true],
          ["AA-BB-CC-DD-EE-FF", true],
          ["aa:bb-cc:dd:ee:ff", false],
          ["aa:bb:cc:dd:ee", false],
        ],
        E164: [
          ["+14155552671", true],
          ["+8613800138000", true],
          ["+014155552671", false],
          ["+1234567890123456", false], // >15 digits
          ["+1 415 555 2671", false],
        ],
        AsciiId: [
          ["order_123-abc", true],
          ["order 123", false],
          ["", false],
        ],
        IsoDate: [
          ["2000-02-29", true], // divisible by 400 -> leap year
          ["2024-02-29", true],
          ["1900-02-29", false], // century non-leap year!
          ["2025-02-29", false],
          ["2024-04-31", false],
          ["2024-00-10", false],
          ["2024-13-10", false],
          ["2024-01-00", false],
        ],
        IsoDateTime: [
          ["2024-02-29t23:59:60z", true], // lowercase t/z + UTC leap second
          ["2024-03-01T07:59:60+08:00", true], // non-UTC offset converting to 23:59 UTC!
          ["2024-02-28T18:59:60-05:00", true], // negative offset converting to 23:59 UTC!
          ["2024-03-01T08:00:60+08:00", false], // converts to 00:00 UTC -> invalid leap second
          ["1900-02-29T12:00:00Z", false],
          ["2024-01-01T12:00:00", false], // missing timezone
          ["2024-01-01T12:00:00+24:00", false],
        ],
        IsoTime: [
          ["23:59:60Z", true],
          ["23:59:60z", true],
          ["07:59:60+08:00", true], // covers non-UTC leap second branch in validateIsoTime
          ["18:59:60-05:00", true],
          ["08:00:60+08:00", false],
          ["22:59:60Z", false],
          ["24:00:00Z", false],
        ],
        Email: [
          ["user+tag@example.org", true],
          ["user@[IPv6:2001:db8::1]", true],
          ["user@[192.0.2.1]", true],
          ["user@[256.0.2.1]", false],
          ["user@example.org\n", false],
          [`${"a".repeat(245)}@example.org`, false], // > 254 chars
        ],
        MetaChars: [
          ["^(a+)mid$[0-9]*?tail\\.|", true],
          ["aaaaamid5tail.", false], // proves metacharacters are matched literally, NOT as regex!
        ],
        EmojiLen: [
          ["🚀", true], // UTF-16 code-unit length 2
          ["a", false],
          ["🚀🚀", false],
        ],
      };

      for (const [name, entries] of Object.entries(cases)) {
        const schema = schemas[name]!;
        const aotIs = mod[`is${name}`] as (v: unknown) => boolean;
        const aotDec = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        for (const [val, ok] of entries) {
          expect(schema.is(val)).toBe(ok);
          expect(aotIs(val)).toBe(ok);
          const rd = schema.decode(val);
          const ad = aotDec(val);
          expect(rd.ok).toBe(ok);
          expect(ad).toEqual(rd);
        }
      }

      // Unicode whitespace trim + "ß".toUpperCase() === "SS" (length 2 -> passes max:2; "ßx" -> "SSX" length 3 -> fails max:2)
      const okSharp = TrimUpperBound.decode("\u00A0\uFEFFß\t\n");
      const aotOkSharp = (mod.decodeTrimUpperBound as (v: unknown) => Result<unknown>)(
        "\u00A0\uFEFFß\t\n",
      );
      expect(okSharp).toEqual({ ok: true, value: "SS" });
      expect(aotOkSharp).toEqual(okSharp);

      const badSharp = TrimUpperBound.decode(" ßx ");
      const aotBadSharp = (mod.decodeTrimUpperBound as (v: unknown) => Result<unknown>)(" ßx ");
      expect(badSharp.ok).toBe(false);
      expect(aotBadSharp).toEqual(badSharp);
    } finally {
      await cleanup();
    }
  });

  test("Category 3: deep frozen/sealed inputs, Object.create(null), Symbol keys, and zero input mutation", async () => {
    const Payload = s.object({
      name: s.string().trim(),
      qty: s.codec.intString({ min: 1 }),
      tags: s.array(s.string().toLowerCase()).default(() => ["default"]),
    });
    const StrictObj = s.object({ a: s.int() }).strict();
    const PassObj = s.object({ a: s.int() }).passthrough();
    const MapSch = s.map(s.string().trim(), s.codec.intString());
    const SetSch = s.set(s.string().trim());

    const schemas: Record<string, ExecSchema> = { Payload, StrictObj, PassObj, MapSch, SetSch };
    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      // Deeply frozen & sealed inputs must decode cleanly without throwing or mutating input
      const frozenInput = Object.freeze({
        name: "  Alice  ",
        qty: "5",
        tags: Object.freeze(["NEW", "VIP"]),
        extra: "dropped",
      });
      const sealedInput = Object.seal({ name: " Bob ", qty: "2" });

      for (const inp of [frozenInput, sealedInput]) {
        const refRes = Payload.decode(inp);
        const aotRes = (mod.decodePayload as (v: unknown) => Result<unknown>)(inp);
        expect(refRes.ok).toBe(true);
        expect(aotRes).toEqual(refRes);
      }
      expect(frozenInput.name).toBe("  Alice  ");
      expect(frozenInput.tags).toEqual(["NEW", "VIP"]);
      expect("extra" in frozenInput).toBe(true);

      // Object.create(null) inputs across strip / strict / passthrough
      const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
        name: " NullProto ",
        qty: "7",
        extra: 1,
      });
      const npRef = Payload.decode(nullProto);
      const npAot = (mod.decodePayload as (v: unknown) => Result<unknown>)(nullProto);
      expect(npRef).toEqual({
        ok: true,
        value: { name: "NullProto", qty: 7, tags: ["default"] },
      });
      expect(npAot).toEqual(npRef);

      const nullStrict = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
      expect(StrictObj.decode(nullStrict)).toEqual({ ok: true, value: { a: 1 } });
      expect((mod.decodeStrictObj as (v: unknown) => Result<unknown>)(nullStrict)).toEqual({
        ok: true,
        value: { a: 1 },
      });

      // Symbol keys on objects must NOT be flagged as unrecognized string keys in strict mode
      const sym = Symbol("internal");
      const withSym = { a: 42, [sym]: "ignored" };
      expect(StrictObj.is(withSym)).toBe(true);
      expect((mod.isStrictObj as (v: unknown) => boolean)(withSym)).toBe(true);
      expect(StrictObj.decode(withSym)).toEqual({ ok: true, value: { a: 42 } });
      expect((mod.decodeStrictObj as (v: unknown) => Result<unknown>)(withSym)).toEqual({
        ok: true,
        value: { a: 42 },
      });
      expect(PassObj.decode(withSym)).toEqual({ ok: true, value: { a: 42 } });
      expect((mod.decodePassObj as (v: unknown) => Result<unknown>)(withSym)).toEqual({
        ok: true,
        value: { a: 42 },
      });

      // Map and Set decoding clones instead of mutating caller's collections
      const origMap = new Map<string, string>([["  k1  ", "10"]]);
      const mRef = MapSch.decode(origMap);
      const mAot = (mod.decodeMapSch as (v: unknown) => Result<Map<string, number>>)(origMap);
      expect(mRef.ok).toBe(true);
      expect(mAot).toEqual(mRef);
      expect(origMap.get("  k1  ")).toBe("10");
      expect(origMap.has("k1")).toBe(false);

      const origSet = new Set<string>(["  x  "]);
      const sRef = SetSch.decode(origSet);
      const sAot = (mod.decodeSetSch as (v: unknown) => Result<Set<string>>)(origSet);
      expect(sRef.ok).toBe(true);
      expect(sAot).toEqual(sRef);
      expect(origSet.has("  x  ")).toBe(true);
      expect(origSet.has("x")).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("Category 5: full s.coerce.* and s.codec.* matrix including cloning, falsy traps & top-level JSON values", async () => {
    const CoerceBool = s.coerce.boolean();
    const StringBool = s.codec.stringBool();
    const CoerceNum = s.coerce.number();
    const CoerceInt = s.coerce.int();
    const CoerceBig = s.coerce.bigint();
    const CoerceDate = s.coerce.date();
    const CoerceStr = s.coerce.string();
    const NumStr = s.codec.numberString();
    const IntStr = s.codec.intString();
    const BigStr = s.codec.bigintString({ min: -100n, max: 100n });
    const JsonAny = s.codec.jsonString();
    const JsonObj = s.codec.jsonString(s.object({ count: s.safeInt({ min: 1 }) }));

    const schemas: Record<string, EncodableSchema & ExecSchema> = {
      CoerceBool,
      StringBool,
      CoerceNum,
      CoerceInt,
      CoerceBig,
      CoerceDate,
      CoerceStr,
      NumStr,
      IntStr,
      BigStr,
      JsonAny,
      JsonObj,
    };

    const { mod, cleanup } = await compileAndLoadAot(schemas);
    try {
      const okCases: Record<string, readonly [unknown, unknown][]> = {
        CoerceBool: [
          [true, true],
          [false, false],
          [1, true],
          [0, false],
          [" true ", true],
          ["FALSE", false],
          ["yes", true],
          ["NO", false],
          ["On", true],
          ["off", false],
          ["1", true],
          ["0", false],
        ],
        StringBool: [
          [true, true],
          [false, false],
          ["true", true],
          ["false", false],
          ["YES", true],
          ["no", false],
          ["on", true],
          ["off", false],
          ["1", true],
          ["0", false],
        ],
        CoerceNum: [
          [0, 0],
          ["-0", -0],
          [" 3.5 ", 3.5],
          ["1e3", 1000],
          ["0x10", 16],
        ],
        CoerceInt: [
          [0, 0],
          ["42", 42],
          ["-7", -7],
          ["1.0", 1],
          [" 100 ", 100],
        ],
        CoerceBig: [
          [5n, 5n],
          [-3, -3n],
          [" 999999999999999999999 ", 999999999999999999999n],
          ["-0", 0n],
        ],
        CoerceStr: [
          ["hi", "hi"],
          [0, "0"],
          [false, "false"],
          [42n, "42"],
        ],
        NumStr: [
          ["0", 0],
          ["-0", -0],
          ["1.25", 1.25],
          ["1e5", 100000],
          ["-2.5e-2", -0.025],
        ],
        IntStr: [
          ["0", 0],
          ["-42", -42],
          [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
          [String(Number.MIN_SAFE_INTEGER), Number.MIN_SAFE_INTEGER],
        ],
        BigStr: [
          ["-100", -100n],
          ["0", 0n],
          ["01", 1n], // bigintString uses /^-?\d+$/ (allows zero-padded numeric IDs)
          ["100", 100n],
        ],
        JsonAny: [
          ["null", null],
          ["false", false],
          ["0", 0],
          ['""', ""],
          ["[]", []],
          ['{"a":1}', { a: 1 }],
        ],
        JsonObj: [['{"count":3,"extra":true}', { count: 3 }]],
      };

      for (const [name, pairs] of Object.entries(okCases)) {
        const schema = schemas[name]!;
        const aotDec = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        for (const [wire, expected] of pairs) {
          const rd = schema.decode(wire);
          const ad = aotDec(wire);
          expect(rd.ok).toBe(true);
          if (rd.ok) expect(rd.value).toEqual(expected);
          expect(ad).toEqual(rd);
        }
      }

      // CoerceDate clones input Date (mutating decoded Date never mutates input Date) & handles epoch 0 and negative epoch
      const origDate = new Date(0);
      const dRef = CoerceDate.decode(origDate);
      const dAot = (mod.decodeCoerceDate as (v: unknown) => Result<Date>)(origDate);
      expect(dRef.ok && dAot.ok).toBe(true);
      if (dRef.ok && dAot.ok) {
        expect(dRef.value.getTime()).toBe(0);
        expect(dRef.value).not.toBe(origDate);
        expect(dAot.value).not.toBe(origDate);
        dRef.value.setFullYear(2099);
        expect(origDate.getTime()).toBe(0);
      }
      expect(CoerceDate.decode(-1000)).toEqual({ ok: true, value: new Date(-1000) });
      expect((mod.decodeCoerceDate as (v: unknown) => Result<Date>)(-1000)).toEqual({
        ok: true,
        value: new Date(-1000),
      });

      const badCases: Record<string, readonly unknown[]> = {
        CoerceBool: ["", " ", "2", 2, -1, null, undefined, {}, []],
        StringBool: [0, 1, "", " ", "maybe", null, undefined],
        CoerceNum: ["", "   ", "NaN", "Infinity", null, true, false, [], [1], {}],
        CoerceInt: ["", "1.5", 1.5, "NaN", null, true, false, [1]],
        CoerceBig: ["", "12.3", 12.3, "0xff", "1e5", true, null, undefined],
        CoerceDate: [
          "",
          "   ",
          "invalid",
          Number.NaN,
          Number.POSITIVE_INFINITY,
          null,
          true,
          new Date(Number.NaN),
        ],
        CoerceStr: [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, {}, [], Symbol("x")],
        NumStr: ["", " 1 ", "+1", "01", ".5", "1.", "NaN", "Infinity", 1],
        IntStr: ["", "01", "+1", "1e3", "1.0", String(Number.MAX_SAFE_INTEGER + 1), 1],
        BigStr: ["101", "-101", "+1", "1e5", "1.0", "", 1n],
        JsonAny: ["", "{bad", undefined, 123],
        JsonObj: ['{"count":0}', '{"count":"1"}', "{bad"],
      };

      for (const [name, bads] of Object.entries(badCases)) {
        const schema = schemas[name]!;
        const aotDec = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        for (const bad of bads) {
          const rd = schema.decode(bad);
          const ad = aotDec(bad);
          expect(rd.ok).toBe(false);
          expect(ad).toEqual(rd);
        }
      }
    } finally {
      await cleanup();
    }
  });
});
