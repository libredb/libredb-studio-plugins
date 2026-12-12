/**
 * The words that name an engine, and the reader that finds them on a line.
 *
 * The words are read from every provider manifest at run time, so a new package's words count from its first commit:
 * `engines[].id`, `engines[].displayName`, `engines[].editor.fenceAliases` and `compatibility[].product`, then the
 * spellings no manifest states (`EXTRA_SPELLINGS`, each with the engine it names), less `libredb`, the product's own
 * name. A word is normalized to lower case with white space, `_` and `-` removed, so `Wombat Server` and
 * `wombat-server` are one word.
 *
 * A line names an engine when a word occurs on it in any letter case, where a space of the word also matches `_`, `-`
 * or nothing (so `SQL Server` matches `SqlServer`, `SQL_SERVER` and `sql-server`). A match starts after no letter or
 * digit, or at a camel-case boundary (`isPostgres`); it is followed by no lower-case letter (so `sparkline`,
 * `redistribute` and `oracles` do not match); and it is dropped when it ends in a capital before a capital
 * (`MATERIALIZED`) or in a digit before a digit or a lower-case letter (`s390x`). The longest word is tried first.
 * Whether the match sits in a comment, a string or code is not read.
 * Ported from libredb-studio's scripts/core-engine-prose.ts, whose source tier held the SDK.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** A spelling of an engine that no manifest states, with the engine id it names. */
export interface ExtraSpelling {
  readonly spelling: string;
  readonly engine: string;
}

/** The spellings no manifest states: libredb-studio's prose guard's list, and the vendor its vector seam guard refused. */
export const EXTRA_SPELLINGS: readonly ExtraSpelling[] = [
  { spelling: "K8s", engine: "kubernetes" },
  { spelling: "PL/SQL", engine: "oracle" },
  { spelling: "Scylla", engine: "cassandra" },
  { spelling: "MinIO", engine: "s3" },
  { spelling: "Percona", engine: "mysql" },
  { spelling: "Doris", engine: "mysql" },
  { spelling: "Cloudberry", engine: "postgres" },
  { spelling: "Dragonfly", engine: "redis" },
  { spelling: "CQL", engine: "cassandra" },
  { spelling: "sqlcmd", engine: "mssql" },
  { spelling: "Zilliz", engine: "milvus" },
];

/**
 * The product's own name, which names no engine in prose: the package scope `@libredb/` and the product are named by
 * it, though the demo provider's engine id is the same word.
 */
export const PRODUCT_WORDS: ReadonlySet<string> = new Set(["libredb"]);

/** One word for every spelling that differs only in letter case, white space, `_` or `-`. */
export function normalize(word: string): string {
  return word.toLowerCase().replace(/[\s_-]/g, "");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The words the provider manifests under `root` state, and the engine ids they serve.
 *
 * @throws {Error} Naming the file, for a provider directory with no manifest, a manifest that is not JSON, or one with
 *   no engines array or an engine with no string id.
 */
function manifestWords(root: string): { readonly words: string[]; readonly ids: Set<string> } {
  const providers = path.join(root, "providers");
  const words: string[] = [];
  const ids = new Set<string>();
  for (const name of readdirSync(providers).sort()) {
    if (!statSync(path.join(providers, name)).isDirectory()) continue;
    const file = `providers/${name}/libredb-provider.json`;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(path.join(root, file), "utf8"));
    } catch (error) {
      throw new Error(`${file} is missing or not JSON: ${(error as Error).message}`, { cause: error });
    }
    if (!isObject(value) || !Array.isArray(value.engines)) throw new Error(`${file} has no engines array`);
    for (const engine of value.engines) {
      if (!isObject(engine) || typeof engine.id !== "string")
        throw new Error(`${file} has an engine with no string id`);
      ids.add(engine.id);
      words.push(engine.id);
      if (typeof engine.displayName === "string") words.push(engine.displayName);
      const aliases = isObject(engine.editor) ? engine.editor.fenceAliases : undefined;
      if (Array.isArray(aliases)) words.push(...aliases.filter((alias): alias is string => typeof alias === "string"));
    }
    if (Array.isArray(value.compatibility)) {
      for (const row of value.compatibility)
        if (isObject(row) && typeof row.product === "string") words.push(row.product);
    }
  }
  return { words, ids };
}

/** The words the provider manifests under `root` state, with the extra spellings whose engine a manifest serves. */
export function engineWords(root: string): string[] {
  const { words, ids } = manifestWords(root);
  for (const extra of EXTRA_SPELLINGS) if (ids.has(extra.engine)) words.push(extra.spelling);
  return [...new Set(words)].filter((word) => !PRODUCT_WORDS.has(normalize(word)));
}

/**
 * Each of `extras` that is stale under the manifests of `root`, as libredb-studio's prose guard read its list: a
 * spelling a manifest already states, after normalizing, or one whose engine no manifest serves.
 */
export function staleExtraSpellings(root: string, extras: readonly ExtraSpelling[]): string[] {
  const { words, ids } = manifestWords(root);
  const stated = new Set(words.map(normalize));
  return extras.flatMap(({ spelling, engine }) => {
    if (stated.has(normalize(spelling))) return [`${spelling} (${engine}) is a word a manifest already states`];
    if (!ids.has(engine)) return [`${spelling} (${engine}) names an engine no manifest serves`];
    return [];
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** The pattern of one word: any letter case, and a space that also matches `_`, `-` or nothing. */
function spelled(word: string): string {
  let out = "";
  for (const char of word) {
    if (/\s/.test(char)) out += "[\\s_-]?";
    else if (/[A-Za-z]/.test(char)) out += `[${char.toLowerCase()}${char.toUpperCase()}]`;
    else out += escapeRegExp(char);
  }
  return out;
}

/** The naming pattern over `words`, longest first, with the start and end rules of the module docblock. */
export function namingPattern(words: readonly string[]): RegExp {
  const alternatives = [...words]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map(spelled)
    .join("|");
  return new RegExp(`(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))(?:${alternatives})(?![a-z])`, "g");
}

/** The normalized words `line` names under `pattern`, after the two drop rules. */
export function wordsOn(line: string, pattern: RegExp): Set<string> {
  const found = new Set<string>();
  for (const match of line.matchAll(pattern)) {
    const last = match[0].charAt(match[0].length - 1);
    const next = line.charAt(match.index + match[0].length);
    if (/[A-Z]/.test(last) && /[A-Z]/.test(next)) continue;
    if (/\d/.test(last) && /[\da-z]/.test(next)) continue;
    found.add(normalize(match[0]));
  }
  return found;
}
