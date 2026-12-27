import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fromJsonSchema } from "../../src/index.ts";
import { verifyIdentity, type IdentityMatrix } from "./property-support.ts";

interface JstsCase {
  readonly description: string;
  readonly data: unknown;
  readonly valid: boolean;
}

interface JstsGroup {
  readonly description: string;
  readonly compatibility?: string;
  readonly tags?: readonly string[];
  readonly schema: unknown;
  readonly externalSchemas?: Readonly<Record<string, unknown>>;
  readonly tests: readonly JstsCase[];
}

interface JstsFile {
  readonly description: string;
  readonly tests: readonly JstsGroup[];
}

// Retain the original cross-draft selection. In particular, the core corpus
// includes the historical forms of dependencies, bounds and tuple items.
function included(compat?: string): boolean {
  if (!compat) return true;
  return compat.split(",").some((clause) => {
    const match = /^(<=|<|=)?(3|4|6|7|2019|2020)(?:-\d+)?$/.exec(clause.trim());
    if (!match) return false;
    return !match[1] || (match[1] !== "<" && match[2] === "2020");
  });
}

const SUITE_DIR = path.resolve("test/vendor/json-schema-suite");

const CORE_FILES = [
  "boolean_schema.json",
  "type.json",
  "const.json",
  "enum.json",
  "minimum.json",
  "maximum.json",
  "multipleOf.json",
  "minLength.json",
  "maxLength.json",
  "pattern.json",
  "properties.json",
  "patternProperties.json",
  "required.json",
  "additionalProperties.json",
  "minProperties.json",
  "maxProperties.json",
  "propertyNames.json",
  "dependentRequired.json",
  "dependentSchemas.json",
  "items.json",
  "minItems.json",
  "maxItems.json",
  "uniqueItems.json",
  "contains.json",
  "anyOf.json",
  "allOf.json",
  "oneOf.json",
  "not.json",
  "if-then-else.json",
  "ref.json",
] as const;

const FORMAT_FILES = [
  "format-uuid.json",
  "format-date.json",
  "format-date-time.json",
  "format-time.json",
  "format-ipv4.json",
  "format-ipv6.json",
  "format-email.json",
] as const;

async function runSuite(files: readonly string[], mode: "core" | "formats" | "all-drafts") {
  const formats = mode === "formats";
  const matrix: IdentityMatrix = {};
  let groups = 0;
  const counts = new Map<string, number>();
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(SUITE_DIR, file), "utf8")) as JstsFile;
    for (const group of raw.tests) {
      if (
        (mode !== "all-drafts" && !included(group.compatibility)) ||
        (formats && group.tags?.includes("format-annotation"))
      )
        continue;
      const opts = {
        validateFormats: formats,
        unicodeCodePointLength: true,
        externalSchemas: group.externalSchemas ?? {},
      };
      const label = `${file} / ${group.description}`;
      try {
        matrix["G" + groups++] = {
          schema: fromJsonSchema(group.schema, opts),
          cases: group.tests.map((tc) => [tc.data, tc.valid, `${label} / ${tc.description}`]),
        };
      } catch (cause) {
        throw new Error(`Cannot import ${label}`, { cause });
      }
      counts.set(file, (counts.get(file) ?? 0) + group.tests.length);
    }
  }
  await verifyIdentity(matrix);
  return { groups, counts, cases: [...counts.values()].reduce((s, n) => s + n, 0) };
}

describe("Official JSON Schema Test Suite on Ref and generated AOT", () => {
  test("all selected core groups compile and validate every case", async () => {
    const { groups, cases } = await runSuite(CORE_FILES, "core");
    expect(groups).toBe(266);
    expect(cases).toBe(953);
    console.log(`Core: ${groups} groups, ${cases} cases`);
  });
  // Include the 2019 recursive forms, 2020 URI references and named
  // dynamic references from the next draft. No compatibility filtering.
  for (const [file, numGroups, numCases] of [
    ["unevaluatedProperties.json", 48, 138],
    ["unevaluatedItems.json", 54, 120],
    ["dynamicRef.json", 36, 77],
    ["optional/dynamicRef.json", 2, 4],
    ["recursiveRef.json", 10, 36],
    ["anchor.json", 9, 18],
  ] as const) {
    test(`${file} across all drafts (${numGroups} groups, ${numCases} cases)`, async () => {
      const { groups, cases } = await runSuite([file], "all-drafts");
      expect(groups).toBe(numGroups);
      expect(cases).toBe(numCases);
    });
  }
  test("all format assertions including email agree with the official expectations", async () => {
    const { counts, cases } = await runSuite(FORMAT_FILES, "formats");
    expect([...counts.values()]).toEqual([29, 82, 50, 42, 41, 51, 71]);
    console.log(`Formats: ${cases} cases including ${counts.get("format-email.json")} email cases`);
  });
});
