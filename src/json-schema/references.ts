export class UnsupportedJsonSchemaError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "UnsupportedJsonSchemaError";
  }
}

type RawSchema = Record<string, unknown>;
export type Bindings = ReadonlyMap<string, RawSchema>;
export const REFERENCE_KEYS = ["$ref", "$dynamicRef", "$recursiveRef"] as const;
// Dynamic anchor names cannot be empty. Draft 2019-09 uses the empty
// fragment for the one anonymous recursive binding.
const recursiveName = "";
const draft2019 = "https://json-schema.org/draft/2019-09/schema";
const draft2020 = "https://json-schema.org/draft/2020-12/schema";
const legacyAnchorName = /^[A-Za-z][-A-Za-z0-9._:]*$/;
const anchorName = /^[A-Za-z_][-A-Za-z0-9._]*$/;

function absolute(uri: string, base: string): string {
  try {
    return new URL(uri, base).href.replace(/#$/, "");
  } catch {
    throw new UnsupportedJsonSchemaError(`Invalid schema URI: ${uri}`);
  }
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    throw new UnsupportedJsonSchemaError(`Malformed percent-encoding in $ref: #${fragment}`);
  }
}

function pointer(root: unknown, path: string): unknown {
  let node = root;
  for (const token of path.slice(1).split("/")) {
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (
      /~(?:[^01]|$)/.test(token) ||
      !node ||
      typeof node !== "object" ||
      !Object.hasOwn(node, key) ||
      (Array.isArray(node) && !/^(0|[1-9]\d*)$/.test(key))
    ) {
      throw new UnsupportedJsonSchemaError(`Unresolved JSON Pointer: #${path}`);
    }
    node = (node as RawSchema)[key];
  }
  return node;
}

// Only schema-valued positions establish URI scopes. Data inside const, enum,
// examples, etc. must never participate in reference resolution.
const maps = [
  "$defs",
  "definitions",
  "properties",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
];
const groups = ["allOf", "anyOf", "oneOf", "prefixItems"];
const singles = [
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
];

/** Per-import, offline registry. A retrieval URI and an $id may name the same resource. */
export class SchemaResources {
  readonly root: unknown;
  tracksEvaluation = false;
  private readonly dynamic = new Map<string, Map<string, RawSchema>>();
  private readonly referencedNames = new Set<string>();
  private readonly dialects = new Map<string, string>();
  private readonly indexed = new WeakMap<object, Map<string, RawSchema>>();
  private readonly bases = new WeakMap<object, string>();
  private readonly resources = new Map<string, unknown>();
  constructor(
    root: unknown,
    baseUri: string = "schemora://local/root",
    externalSchemas: Readonly<Record<string, unknown>> = {},
  ) {
    const base = absolute(baseUri, "schemora://local/root");
    this.root = this.index(root, base, true);
    this.register(base, this.root);
    for (const [name, document] of Object.entries(externalSchemas)) {
      const uri = absolute(name, base);
      this.register(uri, this.index(document, uri, true));
    }
    // Static references still see every registered URI. Only names a
    // dynamic reference can consult should specialize the compiled graph.
    for (const [base, anchors] of this.dynamic) {
      for (const name of anchors.keys()) if (!this.referencedNames.has(name)) anchors.delete(name);
      if (!anchors.size) this.dynamic.delete(base);
    }
  }
  private register(uri: string, raw: unknown) {
    if (this.resources.has(uri) && this.resources.get(uri) !== raw)
      throw new UnsupportedJsonSchemaError(`Duplicate schema URI: ${uri}`);
    this.resources.set(uri, raw);
  }
  // A JS object reused under two URI bases represents two distinct schema
  // occurrences. Scope their children before caching the compiled graph.
  private index(raw: unknown, parent: string, document = false): unknown {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const input = raw as RawSchema;
    const base = typeof input.$id === "string" ? absolute(input.$id, parent) : parent;
    const byBase = this.indexed.get(raw) ?? new Map<string, RawSchema>();
    const cached = byBase.get(base);
    if (cached) return cached;
    const obj = { ...input };
    byBase.set(base, obj);
    this.indexed.set(raw, byBase);
    this.bases.set(obj, base);
    if (obj.unevaluatedProperties !== undefined || obj.unevaluatedItems !== undefined)
      this.tracksEvaluation = true;
    const resourceRoot = document || obj.$id !== undefined;
    if (resourceRoot) {
      const dialect =
        typeof obj.$schema === "string" ? obj.$schema.replace(/#$/, "") : this.dialects.get(parent);
      if (dialect) this.dialects.set(base, dialect);
    }
    if (obj.$id !== undefined) this.register(base, obj);
    if (obj.$recursiveRef === "#") this.referencedNames.add(recursiveName);
    if (typeof obj.$dynamicRef === "string") {
      const ref = obj.$dynamicRef;
      const hash = ref.indexOf("#");
      const name = hash < 0 ? ref : decodeFragment(ref.slice(hash + 1));
      if (anchorName.test(name) && (hash >= 0 || this.dialects.get(base) !== draft2020))
        this.referencedNames.add(name);
    }
    for (const key of ["$anchor", "$dynamicAnchor"] as const) {
      const name = obj[key];
      if (name === undefined) continue;
      const grammar =
        key === "$anchor" && this.dialects.get(base) === draft2019 ? legacyAnchorName : anchorName;
      if (typeof name !== "string" || !grammar.test(name))
        throw new UnsupportedJsonSchemaError(`Invalid ${key}`);
      this.register(absolute("#" + name, base), obj);
      if (key === "$dynamicAnchor") this.bind(base, name, obj);
    }
    if (obj.$recursiveAnchor !== undefined) {
      if (typeof obj.$recursiveAnchor !== "boolean")
        throw new UnsupportedJsonSchemaError("Invalid $recursiveAnchor");
      // A recursive reference names the resource root, never an unrelated
      // subschema in $defs. Named dynamic anchors can be detached.
      if (obj.$recursiveAnchor && resourceRoot) this.bind(base, recursiveName, obj);
    }
    const scope = (child: unknown) => this.index(child, base);
    for (const key of maps) {
      const map = obj[key];
      if (map && typeof map === "object" && !Array.isArray(map))
        obj[key] = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, scope(v)]));
    }
    for (const key of groups) {
      const list = obj[key];
      if (Array.isArray(list)) obj[key] = list.map(scope);
    }
    for (const key of singles) if (Object.hasOwn(obj, key)) obj[key] = scope(obj[key]);
    if (Object.hasOwn(obj, "items"))
      obj.items = Array.isArray(obj.items) ? obj.items.map(scope) : scope(obj.items);
    return obj;
  }

  private bind(base: string, name: string, raw: RawSchema) {
    const anchors = this.dynamic.get(base) ?? new Map<string, RawSchema>();
    if (anchors.has(name))
      throw new UnsupportedJsonSchemaError(`Duplicate dynamic anchor in ${base}: #${name}`);
    anchors.set(name, raw);
    this.dynamic.set(base, anchors);
  }

  containsEvaluatesItems(obj: object): boolean {
    return this.dialects.get(this.bases.get(obj)!) !== draft2019;
  }

  anchorsFor(obj: object): Bindings | undefined {
    return this.dynamic.get(this.bases.get(obj)!);
  }

  // A reference may enter via a retrieval URI while the anchors live at
  // the canonical $id. Decode the fragment once before distinguishing a
  // JSON Pointer from a plain-name anchor.
  private resolve(obj: RawSchema, key: (typeof REFERENCE_KEYS)[number], scope: Bindings): unknown {
    const ref = obj[key];
    if (typeof ref !== "string") throw new UnsupportedJsonSchemaError(`${key} must be a string`);
    if (key === "$recursiveRef" && ref !== "#")
      throw new UnsupportedJsonSchemaError("$recursiveRef must be #");
    const owner = this.bases.get(obj)!;
    // Declared Draft 2020-12 references are always URIs. For the bare-name
    // form, bind the name before resolving any synthetic or opaque base URI.
    if (
      key === "$dynamicRef" &&
      scope.has(ref) &&
      anchorName.test(ref) &&
      this.dialects.get(owner) !== draft2020
    )
      return scope.get(ref);
    const uri = absolute(ref, owner);
    // An explicitly registered fragment (including a boolean document)
    // is addressable even if the containing document was never supplied.
    const exact = this.resources.has(uri);
    const hash = uri.indexOf("#");
    const base = hash < 0 ? uri : uri.slice(0, hash);
    if (!exact && !this.resources.has(base))
      throw new UnsupportedJsonSchemaError(`Unresolved ${key}: ${ref}`);
    const root = this.resources.get(base);
    const fragment = hash < 0 ? "" : decodeFragment(uri.slice(hash + 1));
    if (!fragment) {
      if (
        key === "$recursiveRef" &&
        root &&
        typeof root === "object" &&
        (root as RawSchema).$recursiveAnchor === true
      )
        return scope.get(recursiveName) ?? root;
      return root;
    }
    if (fragment.startsWith("/")) return exact ? this.resources.get(uri) : pointer(root, fragment);
    const canonical = root && typeof root === "object" ? (this.bases.get(root) ?? base) : base;
    const address = exact ? uri : canonical + "#" + fragment;
    if (!this.resources.has(address))
      throw new UnsupportedJsonSchemaError(`Unknown anchor: #${fragment}`);
    const target = this.resources.get(address);
    // A plain $anchor, pointer, or ordinary $ref always keeps its static
    // destination even if an outer resource uses the same anchor name.
    if (key === "$dynamicRef" && this.dynamic.get(canonical)?.get(fragment) === target)
      return scope.get(fragment) ?? target;
    return target;
  }

  targets(obj: RawSchema, scope: Bindings): unknown[] {
    const targets: unknown[] = [];
    for (const key of REFERENCE_KEYS)
      if (Object.hasOwn(obj, key)) targets.push(this.resolve(obj, key, scope));
    return targets;
  }
}
