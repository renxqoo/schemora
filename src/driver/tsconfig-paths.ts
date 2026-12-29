import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isNodeModulesPath } from "./types.ts";

export interface PathRule {
  readonly prefix: string;
  /** Absent suffix denotes an exact alias; empty string denotes a trailing `*`. */
  readonly suffix?: string;
  readonly targets: readonly string[];
}

export interface TsConfigPaths {
  readonly baseDir: string;
  readonly hasBaseUrl: boolean;
  readonly baseUrl?: string;
  readonly paths: readonly PathRule[];
}

interface RawTsConfig {
  readonly extends?: string | readonly string[];
  readonly compilerOptions?: {
    readonly baseUrl?: string;
    readonly paths?: Readonly<Record<string, readonly string[]>>;
  };
}

const MAX_ANCESTOR_DEPTH = 16;
const MAX_EXTENDS_DEPTH = 16;

const NODENEXT_JS_FALLBACKS: readonly (readonly [string, readonly string[]])[] = [
  [".js", [".ts", ".tsx", ".mts"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
  [".jsx", [".tsx"]],
];

const DIR_INDEX_EXTS: readonly string[] = [
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.cts",
  "/index.js",
  "/index.jsx",
  "/index.mjs",
  "/index.cjs",
];

const RESOLVE_EXTS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ...DIR_INDEX_EXTS,
];

const ESM_EXPORT_CONDITION_SET = new Set(["import", "node", "default"]);

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Strips JSONC comments (`//`, `/* ... *\/`) and trailing commas before `}` / `]`
 * without ever modifying content inside JSON string literals.
 */
export function stripJsonComments(text: string): string {
  const len = text.length;
  let out = "";
  let inStr = false;
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < len) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next!;
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }

    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      if (i < len) {
        out += "\n";
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = i < len ? i + 2 : len;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < len) {
        if (isSpaceCode(text.charCodeAt(j))) {
          j++;
          continue;
        }
        if (text[j] === "/" && text[j + 1] === "/") {
          j += 2;
          while (j < len && text[j] !== "\n") j++;
          continue;
        }
        if (text[j] === "/" && text[j + 1] === "*") {
          j += 2;
          while (j < len && !(text[j] === "*" && text[j + 1] === "/")) j++;
          j = j < len ? j + 2 : len;
          continue;
        }
        break;
      }
      if (j < len && (text[j] === "}" || text[j] === "]")) {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function isFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveExistingFileSync(basePath: string, dirOnly = false): string | null {
  if (dirOnly) {
    for (const suffix of DIR_INDEX_EXTS) {
      const candidate = `${basePath}${suffix}`;
      if (isFileSync(candidate)) return candidate;
    }
    return null;
  }

  if (isFileSync(basePath)) return basePath;

  for (const [ext, replacements] of NODENEXT_JS_FALLBACKS) {
    if (basePath.endsWith(ext)) {
      const stem = basePath.slice(0, -ext.length);
      for (const rep of replacements) {
        const candidate = `${stem}${rep}`;
        if (isFileSync(candidate)) return candidate;
      }
      break;
    }
  }

  for (const suffix of RESOLVE_EXTS) {
    const candidate = `${basePath}${suffix}`;
    if (isFileSync(candidate)) return candidate;
  }

  return null;
}

function resolveExtendsPathSync(spec: string, fromDir: string): string | null {
  if (spec.startsWith(".") || path.isAbsolute(spec)) {
    const raw = path.resolve(fromDir, spec);
    if (isFileSync(raw)) return raw;
    if (!raw.endsWith(".json") && isFileSync(`${raw}.json`)) return `${raw}.json`;
    const nested = path.join(raw, "tsconfig.json");
    if (isFileSync(nested)) return nested;
    return null;
  }

  const parts = splitBarePackageSpecifier(spec);
  if (parts === null) return null;

  let cur = path.resolve(fromDir);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const pkgDir = path.join(cur, "node_modules", parts.pkgName);
    if (parts.subpath === ".") {
      const direct = path.join(pkgDir, "tsconfig.json");
      if (isFileSync(direct)) return direct;
      const fromPkg = resolvePackageDirEntrySync(pkgDir, ".");
      if (fromPkg !== null) return fromPkg;
    } else {
      const raw = path.resolve(pkgDir, parts.subpath);
      if (isFileSync(raw)) return raw;
      if (!raw.endsWith(".json") && isFileSync(`${raw}.json`)) return `${raw}.json`;
      const nested = path.join(raw, "tsconfig.json");
      if (isFileSync(nested)) return nested;
      const fromPkg = resolvePackageDirEntrySync(pkgDir, parts.subpath);
      if (fromPkg !== null) return fromPkg;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function expandConfigDir(value: string, rootConfigDir: string): string {
  return value.includes("${configDir}")
    ? value.replaceAll("${configDir}", () => rootConfigDir)
    : value;
}

interface MergedConfigState {
  baseUrl?: string;
  rawPaths?: Readonly<Record<string, readonly string[]>>;
  pathsDeclaredDir?: string;
}

function collectTsConfigChainSync(
  configPath: string,
  rootConfigDir: string,
  visited: Set<string>,
  depth: number,
  state: MergedConfigState,
  watched?: Set<string>,
): void {
  if (depth > MAX_EXTENDS_DEPTH) return;
  const abs = path.resolve(configPath);
  const canonical = (() => {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  })();
  if (visited.has(canonical)) return;
  visited.add(canonical);

  let raw: string;
  try {
    raw = fs.readFileSync(abs, "utf8");
  } catch {
    return;
  }

  if (watched !== undefined && !isNodeModulesPath(abs)) {
    watched.add(abs);
  }

  let parsed: RawTsConfig;
  try {
    const rawParsed: unknown = JSON.parse(stripJsonComments(raw));
    if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      return;
    }
    parsed = rawParsed;
  } catch {
    return;
  }

  const configDir = path.dirname(abs);
  if (typeof parsed.extends === "string") {
    const parentPath = resolveExtendsPathSync(parsed.extends, configDir);
    if (parentPath !== null) {
      collectTsConfigChainSync(parentPath, rootConfigDir, visited, depth + 1, state, watched);
    }
  } else if (Array.isArray(parsed.extends)) {
    for (const parentSpec of parsed.extends) {
      if (typeof parentSpec !== "string") continue;
      const parentPath = resolveExtendsPathSync(parentSpec, configDir);
      if (parentPath !== null) {
        collectTsConfigChainSync(parentPath, rootConfigDir, visited, depth + 1, state, watched);
      }
    }
  }

  const co = parsed.compilerOptions;
  if (co === undefined || co === null || typeof co !== "object") return;
  if (typeof co.baseUrl === "string") {
    const expanded = expandConfigDir(co.baseUrl, rootConfigDir);
    state.baseUrl = path.resolve(configDir, expanded);
  }
  if (
    co.paths !== undefined &&
    co.paths !== null &&
    typeof co.paths === "object" &&
    !Array.isArray(co.paths)
  ) {
    state.rawPaths = co.paths;
    state.pathsDeclaredDir = configDir;
  }
}

export function loadTsConfigPathsSync(
  startDir: string,
  watched?: Set<string>,
): TsConfigPaths | null {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const candidate = path.join(cur, "tsconfig.json");
    if (isFileSync(candidate)) {
      const state: MergedConfigState = {};
      collectTsConfigChainSync(candidate, cur, new Set<string>(), 0, state, watched);
      if (state.rawPaths === undefined && state.baseUrl === undefined) {
        return null;
      }

      const pathsBaseDir = state.baseUrl ?? state.pathsDeclaredDir ?? cur;
      const entries: PathRule[] = [];
      if (state.rawPaths !== undefined) {
        for (const [pattern, rawTargets] of Object.entries(state.rawPaths)) {
          if (!Array.isArray(rawTargets)) continue;
          const targets = rawTargets
            .filter((t): t is string => typeof t === "string")
            .map((t) => expandConfigDir(t, cur));
          const star = pattern.indexOf("*");
          if (star === -1) {
            entries.push({ prefix: pattern, targets });
          } else {
            entries.push({
              prefix: pattern.slice(0, star),
              suffix: pattern.slice(star + 1),
              targets,
            });
          }
        }
        // Exact matches precede patterns; ties preserve longest prefix, then declaration order.
        entries.sort(
          (a, b) =>
            Number(a.suffix !== undefined) - Number(b.suffix !== undefined) ||
            b.prefix.length - a.prefix.length,
        );
      }

      return {
        baseDir: pathsBaseDir,
        hasBaseUrl: state.baseUrl !== undefined,
        ...(state.baseUrl !== undefined ? { baseUrl: state.baseUrl } : {}),
        paths: entries,
      };
    }

    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function resolveTsPathRuleSync(spec: string, tsPaths: TsConfigPaths): string | null {
  for (const rule of tsPaths.paths) {
    const matched =
      rule.suffix === undefined
        ? spec === rule.prefix
        : spec.length >= rule.prefix.length + rule.suffix.length &&
          spec.startsWith(rule.prefix) &&
          spec.endsWith(rule.suffix);
    if (!matched) continue;

    const wildcard = spec.slice(rule.prefix.length, spec.length - (rule.suffix?.length ?? 0));
    for (const target of rule.targets) {
      const candidate = path.resolve(
        tsPaths.baseDir,
        target.replace("*", () => wildcard),
      );
      const existing = resolveExistingFileSync(candidate);
      if (existing !== null) return existing;
    }
    break;
  }

  if (tsPaths.hasBaseUrl && tsPaths.baseUrl !== undefined) {
    const candidate = path.resolve(tsPaths.baseUrl, spec);
    const existing = resolveExistingFileSync(candidate);
    if (existing !== null) return existing;
  }

  return null;
}

function splitBarePackageSpecifier(spec: string): { pkgName: string; subpath: string } | null {
  if (spec.length === 0 || spec.startsWith("#")) return null;
  if (spec.startsWith("@")) {
    const first = spec.indexOf("/");
    if (first === -1) return null;
    const second = spec.indexOf("/", first + 1);
    if (second === -1) return { pkgName: spec, subpath: "." };
    return { pkgName: spec.slice(0, second), subpath: `./${spec.slice(second + 1)}` };
  }
  const slash = spec.indexOf("/");
  if (slash === -1) return { pkgName: spec, subpath: "." };
  return { pkgName: spec.slice(0, slash), subpath: `./${spec.slice(slash + 1)}` };
}

function resolveExportTargetValue(
  target: unknown,
  allowRequire: boolean,
): string | null | undefined {
  if (target === null) return null;
  if (typeof target === "string") return target;
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = resolveExportTargetValue(item, allowRequire);
      if (typeof found === "string") return found;
    }
    return undefined;
  }
  if (typeof target === "object") {
    const record = target as Record<string, unknown>;
    for (const cond of Object.keys(record)) {
      if (ESM_EXPORT_CONDITION_SET.has(cond) || (allowRequire && cond === "require")) {
        const found = resolveExportTargetValue(record[cond], allowRequire);
        if (found !== undefined) return found;
      }
    }
  }
  return undefined;
}

function resolveExportTarget(target: unknown): string | null {
  const esm = resolveExportTargetValue(target, false);
  if (esm !== undefined) return esm;
  const cjsFallback = resolveExportTargetValue(target, true);
  return typeof cjsFallback === "string" ? cjsFallback : null;
}

function resolvePackageExportsTarget(exportsField: unknown, subpath: string): string | null {
  if (typeof exportsField === "string") {
    return subpath === "." ? exportsField : null;
  }
  if (Array.isArray(exportsField)) {
    return subpath === "." ? resolveExportTarget(exportsField) : null;
  }
  if (exportsField === null || typeof exportsField !== "object") return null;

  const map = exportsField as Record<string, unknown>;
  const keys = Object.keys(map);
  const isSubpathMap = keys.some((k) => k.startsWith("."));
  if (!isSubpathMap) {
    return subpath === "." ? resolveExportTarget(map) : null;
  }

  if (subpath in map) {
    return resolveExportTarget(map[subpath]);
  }

  // Match pattern exports such as `./*` -> `./dist/*.js` (longest prefix, then longest suffix).
  let bestKey: string | null = null;
  let bestPrefixLen = -1;
  let bestSuffixLen = -1;
  let bestMatch = "";
  for (const key of keys) {
    const star = key.indexOf("*");
    if (star === -1 || key.indexOf("*", star + 1) !== -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      subpath.length >= prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      (prefix.length > bestPrefixLen ||
        (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen))
    ) {
      bestKey = key;
      bestPrefixLen = prefix.length;
      bestSuffixLen = suffix.length;
      bestMatch = subpath.slice(prefix.length, subpath.length - suffix.length);
    }
  }

  if (bestKey !== null) {
    const rawTarget = resolveExportTarget(map[bestKey]);
    if (rawTarget !== null) {
      return rawTarget.replaceAll("*", () => bestMatch);
    }
  }
  return null;
}

function resolvePackageDirEntrySync(pkgDir: string, subpath: string): string | null {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!isFileSync(pkgJsonPath)) {
    if (subpath === ".") {
      return resolveExistingFileSync(path.join(pkgDir, "index"));
    }
    return resolveExistingFileSync(path.resolve(pkgDir, subpath));
  }

  let pkg: {
    readonly name?: string;
    readonly exports?: unknown;
    readonly module?: string;
    readonly main?: string;
  };
  try {
    const rawParsed: unknown = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      return null;
    }
    pkg = rawParsed;
  } catch {
    return null;
  }

  if (pkg.exports !== undefined) {
    const target = resolvePackageExportsTarget(pkg.exports, subpath);
    if (target === null) return null;
    const absTarget = path.resolve(pkgDir, target);
    return isFileSync(absTarget) ? absTarget : null;
  }

  if (subpath === ".") {
    for (const field of [
      pkg.module,
      pkg.main,
      "./index.js",
      "./index.mjs",
      "./index.cjs",
      "./index.ts",
    ]) {
      if (typeof field !== "string" || field.length === 0) continue;
      const found = resolveExistingFileSync(path.resolve(pkgDir, field));
      if (found !== null) return found;
    }
    return null;
  }

  return resolveExistingFileSync(path.resolve(pkgDir, subpath));
}

export function resolveEsmPackageFallbackSync(spec: string, sourceDir: string): string | null {
  const parts = splitBarePackageSpecifier(spec);
  if (parts === null) return null;

  let cur = path.resolve(sourceDir);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    // 1. Package self-reference (`package.json` with matching `name` and `exports`)
    const selfPkgJson = path.join(cur, "package.json");
    if (isFileSync(selfPkgJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(selfPkgJson, "utf8")) as {
          readonly name?: string;
          readonly exports?: unknown;
        };
        if (parsed.name === parts.pkgName && parsed.exports !== undefined) {
          const selfHit = resolvePackageDirEntrySync(cur, parts.subpath);
          if (selfHit !== null) return selfHit;
        }
      } catch {
        // ignore malformed package.json
      }
    }

    // 2. Installed package under `node_modules/<pkgName>`
    const pkgDir = path.join(cur, "node_modules", parts.pkgName);
    const hit = resolvePackageDirEntrySync(pkgDir, parts.subpath);
    if (hit !== null) return hit;

    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return null;
}

export function resolveBarePackageSync(spec: string, sourceDir: string): string | null {
  if (isBuiltin(spec) || spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") {
    return null;
  }

  if (typeof Bun !== "undefined") {
    try {
      const resolved = Bun.resolveSync(spec, sourceDir);
      if (path.isAbsolute(resolved) && isFileSync(resolved)) return resolved;
    } catch {
      // fall through to package.json resolver
    }
  }

  return resolveEsmPackageFallbackSync(spec, sourceDir);
}

/**
 * Resolves an import specifier anchored at `sourceDir` into a `file://` URL when
 * it maps to a local file, tsconfig path, or installed package; returns the original
 * specifier for runtime builtins or virtual modules.
 */
export function resolveImportSpecifierSync(
  spec: string,
  sourceDir: string,
  tsPaths: TsConfigPaths | null,
  watched?: Set<string>,
): string {
  if (spec.startsWith("file:")) return spec;

  if (spec.startsWith(".") || path.isAbsolute(spec)) {
    const raw = path.resolve(sourceDir, spec);
    const dirOnly = spec === "." || spec === ".." || spec.endsWith("/");
    const existing = resolveExistingFileSync(raw, dirOnly) ?? raw;
    if (watched !== undefined && !isNodeModulesPath(existing)) {
      watched.add(existing);
    }
    return pathToFileURL(existing).href;
  }

  if (tsPaths !== null) {
    const matched = resolveTsPathRuleSync(spec, tsPaths);
    if (matched !== null) {
      if (watched !== undefined && !isNodeModulesPath(matched)) {
        watched.add(matched);
      }
      return pathToFileURL(matched).href;
    }
  }

  const pkgPath = resolveBarePackageSync(spec, sourceDir);
  if (pkgPath !== null) {
    if (watched !== undefined && !isNodeModulesPath(pkgPath)) {
      watched.add(pkgPath);
    }
    return pathToFileURL(pkgPath).href;
  }

  return spec;
}
