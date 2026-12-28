import { describe, expect, test } from "bun:test";
import type { AnySchema } from "../../src/ir/schema-types.ts";
import {
  refDecode,
  refEncode,
  refIs,
  refStringify,
  refValidateStringify,
} from "../../src/ref/index.ts";
import * as AOT from "../fixtures/conformance.gen.ts";
import * as Schemas from "../fixtures/conformance.schema.ts";

import { createRng } from "./property-support.ts";

const EDGE_PRIMITIVES: readonly unknown[] = [
  null,
  undefined,
  true,
  false,
  0,
  -0,
  1,
  -1,
  0.1,
  0.3,
  0.35,
  42,
  100,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 2,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  "",
  "a",
  "ord-1",
  "ORD-BAD!",
  "pending",
  "paid",
  "shipped",
  "three",
  "four",
  'quote"and\\slash\n\t\u0000',
  "中文🚀",
  "\ud800",
  "a@b.com",
  "+14155550199",
  "550e8400-e29b-41d4-a716-446655440000",
  "2024-02-29T12:00:00.000Z",
  "2023-02-29T12:00:00.000Z",
  [],
  [1, 2],
  ["a", 1, true],
  {},
];

function randomValue(rng: () => number, depth = 0): unknown {
  if (depth >= 3 || rng() < 0.65) {
    return EDGE_PRIMITIVES[Math.floor(rng() * EDGE_PRIMITIVES.length)];
  }
  const kind = Math.floor(rng() * 3);
  if (kind === 0) {
    const len = Math.floor(rng() * 5);
    return Array.from({ length: len }, () => randomValue(rng, depth + 1));
  }
  const obj: Record<string, unknown> =
    rng() < 0.2 ? (Object.create(null) as Record<string, unknown>) : {};
  const keys = [
    "id",
    "status",
    "amount",
    "note",
    "kind",
    "seq",
    "payload",
    "email",
    "phone",
    "value",
    "extra",
    "key",
  ];
  const count = Math.floor(rng() * 5);
  for (let i = 0; i < count; i++) {
    const k = keys[Math.floor(rng() * keys.length)]!;
    obj[k] = randomValue(rng, depth + 1);
  }
  return obj;
}

function mutateValidOrder(rng: () => number): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: rng() < 0.8 ? `ord-${Math.floor(rng() * 1000)}` : rng() < 0.5 ? "" : "BAD!",
    status: ["pending", "paid", "shipped", "unknown"][Math.floor(rng() * 4)],
    amount: rng() < 0.8 ? Math.floor(rng() * 500) : rng() < 0.5 ? -5 : 1.5,
  };
  const noteMode = Math.floor(rng() * 4);
  if (noteMode === 1) base.note = rng() < 0.8 ? `note-${Math.floor(rng() * 100)}` : 123;
  else if (noteMode === 2) base.note = undefined;
  if (rng() < 0.3) base.extra = rng() < 0.5 ? "x" : 999;
  return base;
}

interface FuzzTarget {
  readonly name: string;
  readonly schema: AnySchema;
  readonly aotIs: (v: unknown) => boolean;
  readonly aotDecode: (v: unknown) => {
    readonly ok: boolean;
    readonly value?: unknown;
    readonly issues?: readonly unknown[];
  };
  readonly aotEncode?: (v: never) => {
    readonly ok: boolean;
    readonly value?: unknown;
    readonly issues?: readonly unknown[];
  };
  readonly aotStringify?: (v: never) => string;
  readonly aotValidateStringify?: (v: unknown) => {
    readonly ok: boolean;
    readonly value?: string;
    readonly issues?: readonly unknown[];
  };
  readonly generator: (rng: () => number) => unknown;
}

describe("Differential Fuzzing Harness: AOT === Ref across 5,000+ Randomized & Adversarial Inputs", () => {
  const targets: readonly FuzzTarget[] = [
    {
      name: "OrderSchema (strip)",
      schema: Schemas.OrderSchema,
      aotIs: AOT.isOrder,
      aotDecode: AOT.decodeOrder,
      aotEncode: AOT.encodeOrder,
      aotStringify: AOT.stringifyOrder,
      aotValidateStringify: AOT.validateStringifyOrder,
      generator: (rng) => (rng() < 0.6 ? mutateValidOrder(rng) : randomValue(rng)),
    },
    {
      name: "StrictOrderSchema (reject)",
      schema: Schemas.StrictOrderSchema,
      aotIs: AOT.isStrictOrder,
      aotDecode: AOT.decodeStrictOrder,
      aotEncode: AOT.encodeStrictOrder,
      aotStringify: AOT.stringifyStrictOrder,
      aotValidateStringify: AOT.validateStringifyStrictOrder,
      generator: (rng) => (rng() < 0.6 ? mutateValidOrder(rng) : randomValue(rng)),
    },
    {
      name: "PassthroughOrderSchema",
      schema: Schemas.PassthroughOrderSchema,
      aotIs: AOT.isPassthroughOrder,
      aotDecode: AOT.decodePassthroughOrder,
      aotStringify: AOT.stringifyPassthroughOrder,
      aotValidateStringify: AOT.validateStringifyPassthroughOrder,
      generator: (rng) => (rng() < 0.6 ? mutateValidOrder(rng) : randomValue(rng)),
    },
    {
      name: "Union20Schema",
      schema: Schemas.Union20Schema,
      aotIs: AOT.isUnion20,
      aotDecode: AOT.decodeUnion20,
      aotStringify: AOT.stringifyUnion20,
      aotValidateStringify: AOT.validateStringifyUnion20,
      generator: (rng) =>
        rng() < 0.6
          ? {
              kind: `ev_${Math.floor(rng() * 23)}`,
              seq: rng() < 0.8 ? Math.floor(rng() * 100) : 1.5,
              payload: rng() < 0.8 ? "ok" : 123,
            }
          : randomValue(rng),
    },
    {
      name: "ImplicitUnionSchema",
      schema: Schemas.ImplicitUnionSchema,
      aotIs: AOT.isImplicitUnion,
      aotDecode: AOT.decodeImplicitUnion,
      generator: (rng) => {
        const mode = Math.floor(rng() * 5);
        if (mode === 0) return { email: rng() < 0.7 ? "a@b.com" : "bad" };
        if (mode === 1) return { phone: rng() < 0.7 ? "+14155550199" : "123" };
        if (mode === 2) return { email: "a@b.com", phone: "+14155550199" };
        return randomValue(rng);
      },
    },
    {
      name: "KeyTypeUnionSchema",
      schema: Schemas.KeyTypeUnionSchema,
      aotIs: AOT.isKeyTypeUnion,
      aotDecode: AOT.decodeKeyTypeUnion,
      generator: (rng) => {
        const mode = Math.floor(rng() * 4);
        if (mode === 0) return { value: "hi", label: rng() < 0.7 ? "ok" : 1 };
        if (mode === 1) return { value: rng() < 0.7 ? 10 : 10.5, unit: "kg" };
        if (mode === 2) return { value: rng() < 0.7 ? true : null };
        return randomValue(rng);
      },
    },
    {
      name: "MultiTypeUnionSchema",
      schema: Schemas.MultiTypeUnionSchema,
      aotIs: AOT.isMultiTypeUnion,
      aotDecode: AOT.decodeMultiTypeUnion,
      generator: randomValue,
    },
    {
      name: "TupleRestSchema",
      schema: Schemas.TupleRestSchema,
      aotIs: AOT.isTupleRest,
      aotDecode: AOT.decodeTupleRest,
      generator: (rng) =>
        rng() < 0.6
          ? [
              rng() < 0.8 ? "s" : "",
              rng() < 0.8 ? 5 : 5.5,
              ...Array.from({ length: Math.floor(rng() * 4) }, () => (rng() < 0.8 ? true : "no")),
            ]
          : randomValue(rng),
    },
    {
      name: "RecordSchema",
      schema: Schemas.RecordSchema,
      aotIs: AOT.isRecord,
      aotDecode: AOT.decodeRecord,
      generator: (rng) => {
        if (rng() > 0.6) return randomValue(rng);
        const o: Record<string, unknown> = {};
        const count = Math.floor(rng() * 4);
        for (let i = 0; i < count; i++) {
          const k = rng() < 0.8 ? `key_${i}` : `BAD-${i}`;
          o[k] = rng() < 0.8 ? i : -1;
        }
        return o;
      },
    },
    {
      name: "TypiaConstantAtomicUnionSchema",
      schema: Schemas.TypiaConstantAtomicUnionSchema,
      aotIs: AOT.isTypiaConstantAtomicUnion,
      aotDecode: AOT.decodeTypiaConstantAtomicUnion,
      generator: randomValue,
    },
  ];

  test("AOT and Ref agree 100% on 5,000 fuzzed inputs (500 per schema target)", () => {
    const rng = createRng(20261226);
    let totalChecks = 0;

    for (const target of targets) {
      for (let i = 0; i < 500; i++) {
        const input = i < EDGE_PRIMITIVES.length ? EDGE_PRIMITIVES[i] : target.generator(rng);

        // 1. `is` parity
        const expectedIs = refIs(target.schema, input);
        const actualIs = target.aotIs(input);
        if (actualIs !== expectedIs) {
          throw new Error(
            `[${target.name}] is() mismatch on iter ${i}: expected=${expectedIs} actual=${actualIs} input=${JSON.stringify(input)}`,
          );
        }

        // 2. `decode` parity
        const expectedDec = refDecode(target.schema, input);
        const actualDec = target.aotDecode(input);
        if (actualDec.ok !== expectedDec.ok) {
          throw new Error(
            `[${target.name}] decode().ok mismatch on iter ${i}: expected=${expectedDec.ok} actual=${actualDec.ok} input=${JSON.stringify(input)}`,
          );
        }
        if (expectedDec.ok && actualDec.ok) {
          expect(actualDec.value).toEqual(expectedDec.value);

          // 3. `encode` parity when available
          if (target.aotEncode !== undefined) {
            const expectedEnc = refEncode(target.schema as never, expectedDec.value as never);
            const actualEnc = target.aotEncode(actualDec.value as never);
            expect(actualEnc).toEqual(expectedEnc);
          }

          // 4. `stringify` parity when available
          if (target.aotStringify !== undefined) {
            const expectedStr = refStringify(target.schema, expectedDec.value);
            const actualStr = target.aotStringify(actualDec.value as never);
            expect(actualStr).toBe(expectedStr);
          }
        } else if (!expectedDec.ok && !actualDec.ok) {
          expect(actualDec.issues?.length ?? 0).toBeGreaterThan(0);
          expect(actualDec.issues).toEqual(expectedDec.issues);
        }

        // 5. `validateStringify` parity (both valid and invalid inputs)
        if (target.aotValidateStringify !== undefined) {
          const expectedVs = refValidateStringify(target.schema, input);
          const actualVs = target.aotValidateStringify(input);
          expect(actualVs).toEqual(expectedVs);
        }
        totalChecks++;
      }
    }

    expect(totalChecks).toBe(5000);
  });
});
