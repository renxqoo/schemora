import { runSuite } from "./_harness.ts";

const N = 64;
const reId = /^[a-z0-9-]+$/;

// Pool of 64 distinct objects (half with `note`, half without `note`, half with extra keys)
interface SampleObj {
  id: string;
  status: string;
  amount: number;
  note?: string;
  extra?: number;
}

const objPool: SampleObj[] = Array.from({ length: N }, (_, i) => {
  const base: SampleObj = {
    id: `ord-${1000 + i}-abc`,
    status: i % 3 === 0 ? "pending" : i % 3 === 1 ? "paid" : "shipped",
    amount: i * 137 + 1,
  };
  if (i % 2 === 0) base.note = `note-${i}`;
  if (i % 4 === 0) base.extra = i;
  return base;
});

const intPool: number[] = Array.from({ length: N }, (_, i) => i * 10007 + 42);

// 1. Own-property check idioms (exact optionality)
await runSuite({ name: "Idiom A: Own-Property Check (exact optional)", batchSize: N }, [
  {
    name: "Object.hasOwn(v, 'note')",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = objPool[i]!;
        if (Object.hasOwn(v, "note")) acc += v.note!.length;
      }
      return acc;
    },
  },
  {
    name: "Object.prototype.hasOwnProperty.call(v, 'note')",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = objPool[i]!;
        if (Object.prototype.hasOwnProperty.call(v, "note")) acc += v.note!.length;
      }
      return acc;
    },
  },
  {
    name: "'note' in v",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = objPool[i]!;
        if ("note" in v) acc += v.note.length;
      }
      return acc;
    },
  },
  {
    name: "v.note !== undefined || 'note' in v (fast exact)",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = objPool[i]!;
        const n = v.note;
        if (n !== undefined) acc += n.length;
        else if (Object.hasOwn(v, "note")) acc -= 1;
      }
      return acc;
    },
  },
]);

// 2. Integer check idioms
await runSuite({ name: "Idiom B: Integer Validation Check", batchSize: N }, [
  {
    name: "(x | 0) === x (int32 bounded)",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const x = intPool[i]!;
        if (typeof x === "number" && (x | 0) === x && x >= 0) acc += 1;
      }
      return acc;
    },
  },
  {
    name: "Number.isInteger(x)",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const x = intPool[i]!;
        if (typeof x === "number" && Number.isInteger(x) && x >= 0) acc += 1;
      }
      return acc;
    },
  },
  {
    name: "Math.trunc(x) === x (safe int)",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const x = intPool[i]!;
        if (typeof x === "number" && Number.isFinite(x) && Math.trunc(x) === x && x >= 0) acc += 1;
      }
      return acc;
    },
  },
  {
    name: "x % 1 === 0",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const x = intPool[i]!;
        if (typeof x === "number" && x % 1 === 0 && x >= 0) acc += 1;
      }
      return acc;
    },
  },
]);

// 3. Object Strip/Copy Hidden Class idioms
const KEYS = ["id", "status", "amount", "note"] as const;
await runSuite(
  { name: "Idiom C: Object Strip Allocation (V8 Hidden Class / JSC Structure)", batchSize: N },
  [
    {
      name: "Fixed-shape literal (branch on opt)",
      fn: () => {
        let acc = 0;
        for (let i = 0; i < N; i++) {
          const v = objPool[i]!;
          const _0 = v.id;
          const _1 = v.status;
          const _2 = v.amount;
          const _3 = v.note;
          const out =
            _3 !== undefined
              ? { id: _0, status: _1, amount: _2, note: _3 }
              : { id: _0, status: _1, amount: _2 };
          acc += out.amount;
        }
        return acc;
      },
    },
    {
      name: "Dynamic out = {}; out.k = v",
      fn: () => {
        let acc = 0;
        for (let i = 0; i < N; i++) {
          const v = objPool[i]!;
          const out: Record<string, unknown> = {};
          out.id = v.id;
          out.status = v.status;
          out.amount = v.amount;
          if (v.note !== undefined) out.note = v.note;
          acc += out.amount as number;
        }
        return acc;
      },
    },
    {
      name: "Loop out[keys[j]] = v[keys[j]]",
      fn: () => {
        let acc = 0;
        for (let i = 0; i < N; i++) {
          const v = objPool[i] as unknown as Record<string, unknown>;
          const out: Record<string, unknown> = {};
          for (let j = 0; j < KEYS.length; j++) {
            const k = KEYS[j]!;
            const val = v[k];
            if (val !== undefined) out[k] = val;
          }
          acc += out.amount as number;
        }
        return acc;
      },
    },
  ],
);

// 4. Optional field threshold test (3 optional fields vs 6 optional fields)
interface Opt3 {
  req: number;
  a?: number;
  b?: number;
  c?: number;
}
const opt3Pool: Opt3[] = Array.from({ length: N }, (_, i) => {
  const o: Opt3 = { req: i };
  if (i & 1) o.a = i;
  if (i & 2) o.b = i;
  if (i & 4) o.c = i;
  return o;
});

interface Opt6 {
  req: number;
  a?: number;
  b?: number;
  c?: number;
  d?: number;
  e?: number;
  f?: number;
}
const opt6Pool: Opt6[] = Array.from({ length: N }, (_, i) => {
  const o: Opt6 = { req: i };
  if (i & 1) o.a = i;
  if (i & 2) o.b = i;
  if (i & 4) o.c = i;
  if (i & 8) o.d = i;
  if (i & 16) o.e = i;
  if (i & 32) o.f = i;
  return o;
});

await runSuite({ name: "Idiom D1: 3 Optional Fields Copy Strategy", batchSize: N }, [
  {
    name: "Sequential assign on { req }",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = opt3Pool[i]!;
        const out: Opt3 = { req: v.req };
        if (v.a !== undefined) out.a = v.a;
        if (v.b !== undefined) out.b = v.b;
        if (v.c !== undefined) out.c = v.c;
        acc += out.req;
      }
      return acc;
    },
  },
  {
    name: "8-way bitmask fixed literals",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = opt3Pool[i]!;
        const r = v.req;
        const a = v.a;
        const b = v.b;
        const c = v.c;
        const mask =
          (a !== undefined ? 1 : 0) | (b !== undefined ? 2 : 0) | (c !== undefined ? 4 : 0);
        let out: Opt3;
        switch (mask) {
          case 0:
            out = { req: r };
            break;
          case 1:
            out = { req: r, a: a! };
            break;
          case 2:
            out = { req: r, b: b! };
            break;
          case 3:
            out = { req: r, a: a!, b: b! };
            break;
          case 4:
            out = { req: r, c: c! };
            break;
          case 5:
            out = { req: r, a: a!, c: c! };
            break;
          case 6:
            out = { req: r, b: b!, c: c! };
            break;
          default:
            out = { req: r, a: a!, b: b!, c: c! };
            break;
        }
        acc += out.req;
      }
      return acc;
    },
  },
]);

await runSuite({ name: "Idiom D2: 6 Optional Fields Copy Strategy", batchSize: N }, [
  {
    name: "Sequential assign on { req }",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = opt6Pool[i]!;
        const out: Opt6 = { req: v.req };
        if (v.a !== undefined) out.a = v.a;
        if (v.b !== undefined) out.b = v.b;
        if (v.c !== undefined) out.c = v.c;
        if (v.d !== undefined) out.d = v.d;
        if (v.e !== undefined) out.e = v.e;
        if (v.f !== undefined) out.f = v.f;
        acc += out.req;
      }
      return acc;
    },
  },
  {
    name: "Spread conditional { req, ...(a && {a}) }",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = opt6Pool[i]!;
        const out: Opt6 = {
          req: v.req,
          ...(v.a !== undefined ? { a: v.a } : null),
          ...(v.b !== undefined ? { b: v.b } : null),
          ...(v.c !== undefined ? { c: v.c } : null),
          ...(v.d !== undefined ? { d: v.d } : null),
          ...(v.e !== undefined ? { e: v.e } : null),
          ...(v.f !== undefined ? { f: v.f } : null),
        };
        acc += out.req;
      }
      return acc;
    },
  },
]);

// 5. 20-Way Union Dispatch (switch vs if/else vs Map)
const unionPool = Array.from({ length: N }, (_, i) => ({
  kind: `event_${i % 20}`,
  val: i,
}));

const unionTable: Record<string, (v: { kind: string; val: number }) => boolean> = {};
for (let k = 0; k < 20; k++) {
  unionTable[`event_${k}`] = (v) => typeof v.val === "number";
}

await runSuite({ name: "Idiom E: 20-Branch Union Dispatch", batchSize: N }, [
  {
    name: "switch (v.kind) inline",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = unionPool[i]!;
        let ok = false;
        switch (v.kind) {
          case "event_0":
          case "event_1":
          case "event_2":
          case "event_3":
          case "event_4":
          case "event_5":
          case "event_6":
          case "event_7":
          case "event_8":
          case "event_9":
          case "event_10":
          case "event_11":
          case "event_12":
          case "event_13":
          case "event_14":
          case "event_15":
          case "event_16":
          case "event_17":
          case "event_18":
          case "event_19":
            ok = typeof v.val === "number";
            break;
        }
        if (ok) acc++;
      }
      return acc;
    },
  },
  {
    name: "if / else if chain (20 branches)",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = unionPool[i]!;
        const k = v.kind;
        let ok = false;
        if (k === "event_0") ok = typeof v.val === "number";
        else if (k === "event_1") ok = typeof v.val === "number";
        else if (k === "event_2") ok = typeof v.val === "number";
        else if (k === "event_3") ok = typeof v.val === "number";
        else if (k === "event_4") ok = typeof v.val === "number";
        else if (k === "event_5") ok = typeof v.val === "number";
        else if (k === "event_6") ok = typeof v.val === "number";
        else if (k === "event_7") ok = typeof v.val === "number";
        else if (k === "event_8") ok = typeof v.val === "number";
        else if (k === "event_9") ok = typeof v.val === "number";
        else if (k === "event_10") ok = typeof v.val === "number";
        else if (k === "event_11") ok = typeof v.val === "number";
        else if (k === "event_12") ok = typeof v.val === "number";
        else if (k === "event_13") ok = typeof v.val === "number";
        else if (k === "event_14") ok = typeof v.val === "number";
        else if (k === "event_15") ok = typeof v.val === "number";
        else if (k === "event_16") ok = typeof v.val === "number";
        else if (k === "event_17") ok = typeof v.val === "number";
        else if (k === "event_18") ok = typeof v.val === "number";
        else if (k === "event_19") ok = typeof v.val === "number";
        if (ok) acc++;
      }
      return acc;
    },
  },
  {
    name: "Dispatch table obj[v.kind](v)",
    fn: () => {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const v = unionPool[i]!;
        const fn = unionTable[v.kind];
        if (fn !== undefined && fn(v)) acc++;
      }
      return acc;
    },
  },
]);

// 6. Regex vs Manual ASCII scan for /^[a-z0-9-]+$/ (for short IDs!)
const idPool = objPool.map((o) => o.id);
function isAsciiIdManual(s: string): boolean {
  const len = s.length;
  if (len < 1 || len > 36) return false;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) return false;
  }
  return true;
}

await runSuite(
  { name: "Idiom F: Pattern /^[a-z0-9-]+$/ (Regex vs Inline CharCode Loop)", batchSize: N },
  [
    {
      name: "Inline charCodeAt loop",
      fn: () => {
        let acc = 0;
        for (let i = 0; i < N; i++) {
          if (isAsciiIdManual(idPool[i]!)) acc++;
        }
        return acc;
      },
    },
    {
      name: "Hoisted RegExp.test",
      fn: () => {
        let acc = 0;
        for (let i = 0; i < N; i++) {
          const s = idPool[i]!;
          if (s.length >= 1 && s.length <= 36 && reId.test(s)) acc++;
        }
        return acc;
      },
    },
  ],
);
