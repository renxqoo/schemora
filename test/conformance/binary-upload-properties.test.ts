import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  s,
  flattenIssues,
  formatIssues,
  toJsonSchema,
  type EncodableSchema,
  type Result,
} from "../../src/index.ts";
import { auditSchema, diffSchemas } from "../../src/audit/index.ts";
import { analyzeSchema, SchemaCompileError } from "../../src/compiler/mid/analyze.ts";
import { transformInFileCompile } from "../../src/driver/transform-source.ts";
import { compileAndLoadAot } from "./property-support.ts";

type ExecEncodable = EncodableSchema & {
  readonly is: (value: unknown) => boolean;
  readonly decode: (value: unknown) => Result<unknown>;
  readonly encode: (value: never) => Result<unknown>;
  readonly stringify: (value: never) => string;
  readonly validateStringify: (value: unknown) => Result<string>;
};

describe("Web binary & upload primitives (s.file, s.blob, s.uint8Array): Ref === AOT", () => {
  test("file, blob, and uint8Array match identically across Ref and AOT for is/decode/encode/stringify", async () => {
    const AvatarFile = s.file({
      minSize: 2,
      maxSize: 8,
      mime: ["image/png", "TEXT/PLAIN"],
    });
    const ImageBlob = s.blob({ minSize: 1, maxSize: 10, mime: "image/*" });
    const ParamBlob = s.blob({ mime: "text/plain; charset=utf-8" });
    const AnyMimeBlob = s.blob({ mime: "*/*" });
    const Digest32 = s.uint8Array({ length: 32 });
    const BoundedBytes = s.uint8Array({ min: 2, max: 4 });
    const CustomMsgFile = s.file({
      minSize: 2,
      mime: "image/png",
      message: "Upload a valid PNG",
    });
    const UploadForm = s.object({
      avatar: AvatarFile,
      payload: BoundedBytes,
    });

    const schemas: Record<string, ExecEncodable> = {
      AvatarFile,
      ImageBlob,
      ParamBlob,
      AnyMimeBlob,
      Digest32,
      BoundedBytes,
      CustomMsgFile,
      UploadForm,
    };

    const { mod, code, cleanup } = await compileAndLoadAot(schemas);
    try {
      expect(code).not.toContain("new Function");
      expect(code).not.toMatch(/\beval\s*\(/);

      const pngOk = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
      const pngMin = new File([new Uint8Array([1, 2])], "min.png", { type: "image/png" });
      const pngMax = new File([new Uint8Array(8)], "max.png", { type: "image/png" });
      const txtParam = new File(["hello"], "note.txt", { type: "text/plain; charset=utf-8" });
      const txtBare = new File(["hello"], "note.txt", { type: "text/plain" });
      const tooSmall = new File([new Uint8Array([1])], "s.png", { type: "image/png" });
      const tooBig = new File([new Uint8Array(9)], "b.png", { type: "image/png" });
      const wrongMime = new File(["{}"], "a.json", { type: "application/json" });
      const bothBad = new File(["x"], "a.json", { type: "application/json" });
      const plainBlob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
      const emptySubtypeBlob = new Blob(["abc"], { type: "image/" });
      const leadingSemiFile = new File(["abc"], "evil.png", { type: ";image/png" });
      const multiSemiFile = new File(["abc"], "evil2.png", { type: " ; ; image/png" });
      const multiSlashBlob = new Blob(["abc"], { type: "image/png/extra" });
      const spaceMimeBlob = new Blob(["abc"], { type: "image/a b" });
      const noTypeBlob = new Blob(["abc"]);
      const fakeFile = { size: 4, type: "image/png", name: "a.png" };

      const bytes2 = new Uint8Array([1, 2]);
      const bytes4 = new Uint8Array([1, 2, 3, 4]);
      const bytes1 = new Uint8Array([1]);
      const bytes5 = new Uint8Array([1, 2, 3, 4, 5]);
      const bytes32 = new Uint8Array(32);

      const cases: Record<string, readonly [unknown, boolean][]> = {
        AvatarFile: [
          [pngOk, true],
          [pngMin, true],
          [pngMax, true],
          [txtParam, true],
          [txtBare, true],
          [tooSmall, false],
          [tooBig, false],
          [wrongMime, false],
          [bothBad, false],
          [leadingSemiFile, false],
          [multiSemiFile, false],
          [plainBlob, false],
          [fakeFile, false],
          ["not-a-file", false],
          [null, false],
        ],
        ImageBlob: [
          [plainBlob, true],
          [pngOk, true],
          [new Blob(["x"], { type: "image/webp" }), true],
          [new Blob([], { type: "image/png" }), false],
          [new Blob([new Uint8Array(11)], { type: "image/png" }), false],
          [emptySubtypeBlob, false],
          [leadingSemiFile, false],
          [multiSemiFile, false],
          [multiSlashBlob, false],
          [spaceMimeBlob, false],
          [noTypeBlob, false],
          [wrongMime, false],
          [{}, false],
        ],
        ParamBlob: [
          [txtParam, true],
          [txtBare, false],
          [noTypeBlob, false],
        ],
        AnyMimeBlob: [
          [plainBlob, true],
          [wrongMime, true],
          [noTypeBlob, false],
          [emptySubtypeBlob, false],
          [leadingSemiFile, false],
          [multiSlashBlob, false],
          [spaceMimeBlob, false],
          [new Blob(["a"], { type: "notamime" }), false],
        ],
        Digest32: [
          [bytes32, true],
          [new Uint8Array(31), false],
          [new Uint8Array(33), false],
          [new Int8Array(32), false],
          [new ArrayBuffer(32), false],
          [[...bytes32], false],
        ],
        BoundedBytes: [
          [bytes2, true],
          [bytes4, true],
          [bytes1, false],
          [bytes5, false],
          ["ab", false],
        ],
        CustomMsgFile: [
          [pngOk, true],
          [tooSmall, false],
          [wrongMime, false],
          ["bad", false],
        ],
        UploadForm: [
          [{ avatar: pngOk, payload: bytes2, extra: "stripped" }, true],
          [{ avatar: bothBad, payload: bytes1 }, false],
        ],
      };

      for (const [name, entries] of Object.entries(cases)) {
        const schema = schemas[name]!;
        const aotIs = mod[`is${name}`] as (v: unknown) => boolean;
        const aotDecode = mod[`decode${name}`] as (v: unknown) => Result<unknown>;
        const aotEncode = mod[`encode${name}`] as (v: unknown) => Result<unknown>;
        const aotValStr = mod[`validateStringify${name}`] as (v: unknown) => Result<string>;
        const aotStr = mod[`stringify${name}`] as (v: unknown) => string;

        for (const [input, expectedOk] of entries) {
          const refIsVal = schema.is(input);
          expect(refIsVal).toBe(expectedOk);
          expect(aotIs(input)).toBe(expectedOk);

          const refDec = schema.decode(input);
          const aotDec = aotDecode(input);
          expect(refDec.ok).toBe(expectedOk);
          expect(aotDec).toEqual(refDec);

          const refEnc = schema.encode(input as never);
          const aotEnc = aotEncode(input);
          expect(refEnc.ok).toBe(expectedOk);
          expect(aotEnc).toEqual(refEnc);

          if (expectedOk) {
            expect(() =>
              schema.stringify(refDec.ok ? (refDec.value as never) : (input as never)),
            ).toThrow(TypeError);
            expect(() => aotStr(refDec.ok ? refDec.value : input)).toThrow(TypeError);
            const refVs = schema.validateStringify(input);
            const aotVs = aotValStr(input);
            expect(refVs.ok).toBe(false);
            expect(aotVs).toEqual(refVs);
            if (!refVs.ok) expect(refVs.issues[0]?.code).toBe("not_encodable");
          }
        }
      }

      // Verify exact human-readable default messages & flattened form errors
      const formErr = UploadForm.decode({ avatar: bothBad, payload: bytes1 });
      expect(formErr.ok).toBe(false);
      if (!formErr.ok) {
        expect(flattenIssues(formErr.issues).fieldErrors).toEqual({
          avatar: ["must contain at least 2 bytes", "must have MIME type image/png, text/plain"],
          payload: ["must contain at least 2 bytes"],
        });
      }

      const customErr = CustomMsgFile.decode(wrongMime);
      expect(customErr.ok).toBe(false);
      if (!customErr.ok) {
        expect(formatIssues(customErr.issues)).toEqual(["Upload a valid PNG"]);
      }
    } finally {
      await cleanup();
    }
  });

  test("unique arrays compare Uint8Array by bytes and distinct File/Blob by identity", async () => {
    const UniqueBytes = s.array(s.uint8Array(), { unique: true });
    const UniqueFiles = s.array(s.file(), { unique: true });

    const { mod, cleanup } = await compileAndLoadAot({ UniqueBytes, UniqueFiles });
    try {
      const a1 = new Uint8Array([1, 2, 3]);
      const a2 = new Uint8Array([1, 2, 3]);
      const b = new Uint8Array([1, 2, 4]);
      expect(UniqueBytes.is([a1, b])).toBe(true);
      expect((mod.isUniqueBytes as (v: unknown) => boolean)([a1, b])).toBe(true);
      expect(UniqueBytes.is([a1, a2])).toBe(false);
      expect((mod.isUniqueBytes as (v: unknown) => boolean)([a1, a2])).toBe(false);

      const f1 = new File(["a"], "a.txt", { type: "text/plain" });
      const f2 = new File(["b"], "b.txt", { type: "text/plain" });
      expect(UniqueFiles.is([f1, f2])).toBe(true);
      expect((mod.isUniqueFiles as (v: unknown) => boolean)([f1, f2])).toBe(true);
      expect(UniqueFiles.is([f1, f1])).toBe(false);
      expect((mod.isUniqueFiles as (v: unknown) => boolean)([f1, f1])).toBe(false);
    } finally {
      await cleanup();
    }
  });

  test("builder validation, analyzeSchema unsatisfiability, JSON Schema, auditSchema, and diffSchemas", () => {
    expect(() => s.file({ minSize: Number.NaN })).toThrow(RangeError);
    expect(() => s.blob({ maxSize: Number.NaN })).toThrow(RangeError);
    expect(() => s.file({ mime: [] })).toThrow(RangeError);
    expect(() => s.file({ mime: "   " })).toThrow(RangeError);
    expect(() => s.file({ mime: ";image/png" })).toThrow(RangeError);
    expect(() => s.file({ mime: "image/" })).toThrow(RangeError);
    expect(() => s.file({ mime: "notamime" })).toThrow(RangeError);
    expect(() => s.file({ mime: "/png" })).toThrow(RangeError);
    expect(() => s.file({ mime: "/*" })).toThrow(RangeError);
    expect(() => s.file({ mime: "image/*;charset=utf-8" })).toThrow(RangeError);
    expect(() => s.uint8Array({ min: Number.NaN })).toThrow(RangeError);

    expect(() => analyzeSchema(s.file({ minSize: 10, maxSize: 5 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.blob({ minSize: -1 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.file({ minSize: Number.POSITIVE_INFINITY }))).toThrow(
      SchemaCompileError,
    );
    expect(() => analyzeSchema(s.file({ minSize: 1.5, maxSize: 1.7 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.uint8Array({ min: 8, max: 4 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.uint8Array({ max: -1 }))).toThrow(SchemaCompileError);
    expect(() => analyzeSchema(s.uint8Array({ min: Number.POSITIVE_INFINITY }))).toThrow(
      SchemaCompileError,
    );
    expect(() => analyzeSchema(s.uint8Array({ min: 1.5 }))).toThrow(SchemaCompileError);

    const emptyDraft2020 = { $schema: "https://json-schema.org/draft/2020-12/schema" };
    expect(toJsonSchema(s.file({ mime: "image/png" }))).toEqual(emptyDraft2020);
    expect(toJsonSchema(s.blob())).toEqual(emptyDraft2020);
    expect(toJsonSchema(s.uint8Array({ length: 16 }))).toEqual(emptyDraft2020);

    expect(
      auditSchema(s.file(), { llm: true }).findings.some((f) => f.code === "llm_unsupported_type"),
    ).toBe(true);
    expect(
      auditSchema(s.uint8Array(), { llm: true }).findings.some(
        (f) => f.code === "llm_unsupported_type",
      ),
    ).toBe(true);

    // File -> Blob is safe widening; Blob -> File is breaking
    expect(diffSchemas(s.file(), s.blob()).compatible).toBe(true);
    expect(diffSchemas(s.blob(), s.file()).compatible).toBe(false);

    // MIME wildcard widening vs narrowing
    expect(diffSchemas(s.file({ mime: "image/png" }), s.file({ mime: "image/*" })).compatible).toBe(
      true,
    );
    expect(diffSchemas(s.file({ mime: "image/*" }), s.file({ mime: "image/png" })).compatible).toBe(
      false,
    );
    expect(diffSchemas(s.file({ mime: "image/png" }), s.file()).compatible).toBe(true);
    expect(diffSchemas(s.file(), s.file({ mime: "image/png" })).compatible).toBe(false);

    // Size bounds
    expect(diffSchemas(s.file({ maxSize: 100 }), s.file({ maxSize: 200 })).compatible).toBe(true);
    expect(diffSchemas(s.file({ maxSize: 200 }), s.file({ maxSize: 100 })).compatible).toBe(false);
    expect(
      diffSchemas(s.uint8Array({ min: 4, max: 8 }), s.uint8Array({ min: 2, max: 16 })).compatible,
    ).toBe(true);
    expect(
      diffSchemas(s.uint8Array({ min: 2, max: 16 }), s.uint8Array({ min: 4, max: 16 })).compatible,
    ).toBe(false);

    // Intersection merging accepts distinct Uint8Array instances with equal bytes
    const HexToBytes = s.codec({
      name: "hexBytes",
      wire: s.string(),
      domain: s.uint8Array(),
      decode: (hex) => new Uint8Array(hex.split(",").map(Number)),
      encode: (arr) => Array.from(arr).join(","),
    });
    const Both = s.intersection(HexToBytes, HexToBytes);
    const merged = Both.decode("1,2,3");
    expect(merged.ok).toBe(true);
    if (merged.ok) expect(merged.value).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("in-file s.compile emits valid strict TS types for record, readonly, enum intersection, and non-finite literals", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-ts-types-"));
    try {
      const entry = path.join(tmpDir, "types.ts");
      const out = path.join(tmpDir, "types.aot.ts");
      const src = `import { s } from ${JSON.stringify(path.resolve("src/index.ts"))};
export const JsonKeyRec = s.compile(s.record(s.codec.jsonString(s.string()), s.int()), { strictAot: true });
export const UnionKeyRec = s.compile(s.record(s.union([s.literal("a"), s.literal("b")]), s.int()), { strictAot: true });
export const ReadonlyArr = s.compile(s.array(s.int()).readonly(), { strictAot: true });
export const IntersectEnum = s.compile(s.intersection(s.string(), s.enum(["a", 1])), { strictAot: true });
export const InfLit = s.compile(s.literal(Number.POSITIVE_INFINITY), { strictAot: true });
export const InfEnum = s.compile(s.enum([1, Number.POSITIVE_INFINITY]), { strictAot: true });
`;
      await fs.writeFile(entry, src, "utf8");
      const transformed = await transformInFileCompile(src, entry, {
        strictAot: true,
        runtimeImport: path.resolve("src/runtime/index.ts"),
        coreImport: path.resolve("src/index.ts"),
      });
      expect(transformed).not.toBeNull();
      expect(transformed!.code).not.toContain("Record<unknown");
      expect(transformed!.code).toContain('Partial<Record<("a" | "b"), number>>');
      expect(transformed!.code).toContain('(string & ("a" | 1))');
      expect(transformed!.code).not.toContain(": _Result<null>");
      await fs.writeFile(out, transformed!.code, "utf8");
      const check = Bun.spawnSync(["bun", "check", "--no-script", out]);
      expect(check.exitCode, check.stderr.toString() + check.stdout.toString()).toBe(0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("in-file s.compile rebinds File, Blob, and Uint8Array intrinsics against caller shadowing", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "schemora-bin-shadow-"));
    try {
      const entry = path.join(tmpDir, "shadow.ts");
      const out = path.join(tmpDir, "shadow.aot.ts");
      const src = `import { s } from ${JSON.stringify(path.resolve("src/index.ts"))};
const File = 1;
const Blob = 2;
const Uint8Array = 3;
export const Upload = s.compile(
  s.object({
    file: s.file({ minSize: 1, mime: "image/png" }),
    blob: s.blob({ minSize: 1 }),
    bytes: s.uint8Array({ length: 4 }),
  }),
  { strictAot: true },
);
export const shadowed = [File, Blob, Uint8Array];
`;
      await fs.writeFile(entry, src, "utf8");
      const transformed = await transformInFileCompile(src, entry, {
        strictAot: true,
        runtimeImport: path.resolve("src/runtime/index.ts"),
        coreImport: path.resolve("src/index.ts"),
      });
      expect(transformed).not.toBeNull();
      await fs.writeFile(out, transformed!.code, "utf8");
      const mod = (await import(out)) as {
        Upload: { mode: string; decode: (v: unknown) => Result<unknown> };
        shadowed: number[];
      };
      expect(mod.Upload.mode).toBe("aot");
      expect(mod.shadowed).toEqual([1, 2, 3]);
      const ok = mod.Upload.decode({
        file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
        blob: new Blob(["x"]),
        bytes: new Uint8Array([1, 2, 3, 4]),
      });
      expect(ok.ok).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
