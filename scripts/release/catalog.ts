/**
 * The provider catalog, `@libredb/provider-catalog`: the file `catalog.json`, which the release builds and publishes
 * after every provider package it publishes, with provenance, so a catalog never names a version the registry lacks.
 * The package's other files are `products.json` (products.ts) and the logos it names (logos.ts).
 * Studio's provider installer verifies the catalog package as it verifies a provider package and installs only a
 * version the catalog holds a row for, with the same integrity and no withdrawal (libredb/libredb-studio#3538).
 *
 *     { "schema": "libredb.provider-catalog/1", "sequence": 14,
 *       "packages": { "<name>": { "<version>": {
 *         "integrity", "contract", "engines", "native", "stateDirectory", "unpackedSize", "withdrawn", "review" } } } }
 *
 * The forms are those of Studio's reader (src/lib/provider-install/catalog.ts there), which this module's reader
 * holds every catalog it reads or writes to: every object closed and every member required; `sequence` a positive
 * safe integer; each name `@libredb/provider-` and a name of the npm form, never the SDK nor the catalog, with at
 * least one exact version; `integrity` `sha512-` and the canonical base64 of 64 bytes; `contract` `MAJOR.MINOR`;
 * `engines` 1 to 64 distinct engine ids; `native` and `stateDirectory` booleans; `unpackedSize` a positive safe
 * integer; `withdrawn` null or `{ "reason", "advisory" }`, one line each of at most 1,024 and 256 characters; `review`
 * null, the one value this schema defines.
 *
 * Where the rows come from (`nextCatalog`): the registry's latest published catalog is the base, since each of its rows
 * names a version a release published before it. Before the first catalog the base is `catalog/seed.json`, the rows of
 * every provider version published before the catalog existed that passes Studio's checks, and afterwards each seed
 * row must still be in the published catalog as the seed states it, so an edit to the seed is refused rather than
 * ignored. A provider version the release publishes adds its row, read from its manifest and the tarball it publishes;
 * a version already in the catalog with other facts is refused, since a published version's bytes never change.
 * `catalog/withdrawals.json` marks versions withdrawn, each with its reason and its advisory; a withdrawal the
 * published catalog holds and that file no longer lists is refused, so a release never lifts one. `sequence` is the
 * seed's for the first catalog and one higher than the published one's after it, and the catalog's npm version is
 * `1.<sequence>.0` (`catalogVersion`): the major is the schema's.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { type Json, packageLinks } from "./published-form";

/** The catalog package's name. */
export const CATALOG_NAME = "@libredb/provider-catalog";

/** The catalog package's repository-relative directory. */
export const CATALOG_DIRECTORY = "catalog";

/** The seed, read by the release from the catalog's directory. */
export const SEED_FILE = `${CATALOG_DIRECTORY}/seed.json`;

/** The withdrawals, read by the release from the catalog's directory. */
export const WITHDRAWALS_FILE = `${CATALOG_DIRECTORY}/withdrawals.json`;

/**
 * The version of the placeholder the owner publishes to create the package's name on the registry before its trusted
 * publisher can be bound: a registry whose latest catalog version is this one holds no catalog yet.
 */
export const CATALOG_PLACEHOLDER_VERSION = "0.0.0-stage";

const CATALOG_SCHEMA = "libredb.provider-catalog/1";
const TOP_KEYS = ["schema", "sequence", "packages"] as const;
const ROW_KEYS = [
  "integrity",
  "contract",
  "engines",
  "native",
  "stateDirectory",
  "unpackedSize",
  "withdrawn",
  "review",
] as const;
const WITHDRAWN_KEYS = ["reason", "advisory"] as const;

const PROVIDER_NAME = /^@libredb\/provider-[a-z0-9][a-z0-9._-]*$/;
const PACKAGE_NAME_MAX_LENGTH = 214;
const NOT_PROVIDER_PACKAGES: readonly string[] = ["@libredb/provider-sdk", CATALOG_NAME];
const EXACT_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?$/;
const VERSION_MAX_LENGTH = 64;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;
const CONTRACT = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const ENGINE_ID = /^[a-z][a-z0-9]{0,31}$/;
const ENGINE_CAP = 64;
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f]+$/;
const REASON_MAX_LENGTH = 1024;
const ADVISORY_MAX_LENGTH = 256;
const CATALOG_VERSION = /^1\.([1-9][0-9]*)\.0$/;

/** Why a version was withdrawn, and the advisory that says so. */
export interface CatalogWithdrawal {
  readonly reason: string;
  readonly advisory: string;
}

/** What the catalog states of one version of one provider package. */
export interface CatalogRow {
  readonly integrity: string;
  readonly contract: string;
  readonly engines: readonly string[];
  readonly native: boolean;
  readonly stateDirectory: boolean;
  readonly unpackedSize: number;
  readonly withdrawn: CatalogWithdrawal | null;
  readonly review: null;
}

/** A catalog: its sequence and its rows by package name, then by version. */
export interface Catalog {
  readonly sequence: number;
  readonly packages: Readonly<Record<string, Readonly<Record<string, CatalogRow>>>>;
}

/** The withdrawals `catalog/withdrawals.json` states, by package name, then by version. */
export type Withdrawals = Readonly<Record<string, Readonly<Record<string, CatalogWithdrawal>>>>;

/** A row a release adds: a provider version it publishes, or one the registry holds that no catalog row names. */
export interface AddedRow {
  readonly name: string;
  readonly version: string;
  readonly row: CatalogRow;
}

type Problem =
  | "not JSON"
  | "the wrong type"
  | "an unknown key"
  | "a missing key"
  | "not the value allowed"
  | "not of its pattern"
  | "out of range"
  | "too few"
  | "too many"
  | "a duplicate"
  | "out of order"
  | "outside the scope";

/** A refusal of a document, naming its source, the JSON pointer of the value and what is wrong with it. */
class Refusal extends Error {
  constructor(source: string, pointer: string, problem: Problem) {
    super(`${source}: ${pointer === "" ? "the document" : pointer}: ${problem}`);
  }
}

/** A reader of one document, which throws its first refusal. */
export class Reader {
  constructor(readonly source: string) {}

  refuse(pointer: string, problem: Problem): never {
    throw new Refusal(this.source, pointer, problem);
  }

  object(value: unknown, pointer: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) this.refuse(pointer, "the wrong type");
    return value as Record<string, unknown>;
  }

  /** `value` as an object holding exactly `keys`. */
  closed(value: unknown, keys: readonly string[], pointer: string): Record<string, unknown> {
    const object = this.object(value, pointer);
    for (const key of Object.keys(object)) {
      if (!keys.includes(key)) this.refuse(`${pointer}/${pointerToken(key)}`, "an unknown key");
    }
    for (const key of keys) {
      if (!Object.hasOwn(object, key)) this.refuse(`${pointer}/${key}`, "a missing key");
    }
    return object;
  }

  text(value: unknown, pointer: string, isValid: (text: string) => boolean): string {
    if (typeof value !== "string") this.refuse(pointer, "the wrong type");
    if (!isValid(value)) this.refuse(pointer, "not of its pattern");
    return value;
  }

  boolean(value: unknown, pointer: string): boolean {
    if (typeof value !== "boolean") this.refuse(pointer, "the wrong type");
    return value;
  }

  positiveInteger(value: unknown, pointer: string): number {
    if (typeof value !== "number") this.refuse(pointer, "the wrong type");
    if (!Number.isSafeInteger(value) || value < 1) this.refuse(pointer, "out of range");
    return value;
  }

  engines(value: unknown, pointer: string): string[] {
    if (!Array.isArray(value)) this.refuse(pointer, "the wrong type");
    if (value.length === 0) this.refuse(pointer, "too few");
    if (value.length > ENGINE_CAP) this.refuse(pointer, "too many");
    const engines: string[] = [];
    value.forEach((item: unknown, index) => {
      const engine = this.text(item, `${pointer}/${index}`, (text) => ENGINE_ID.test(text));
      if (engines.includes(engine)) this.refuse(`${pointer}/${index}`, "a duplicate");
      engines.push(engine);
    });
    return engines;
  }

  withdrawal(value: unknown, pointer: string): CatalogWithdrawal {
    const object = this.closed(value, WITHDRAWN_KEYS, pointer);
    return {
      reason: this.text(object.reason, `${pointer}/reason`, oneLine(REASON_MAX_LENGTH)),
      advisory: this.text(object.advisory, `${pointer}/advisory`, oneLine(ADVISORY_MAX_LENGTH)),
    };
  }

  row(value: unknown, pointer: string): CatalogRow {
    const object = this.closed(value, ROW_KEYS, pointer);
    const row: CatalogRow = {
      integrity: this.text(object.integrity, `${pointer}/integrity`, (text) => INTEGRITY.test(text)),
      contract: this.text(object.contract, `${pointer}/contract`, (text) => CONTRACT.test(text)),
      engines: this.engines(object.engines, `${pointer}/engines`),
      native: this.boolean(object.native, `${pointer}/native`),
      stateDirectory: this.boolean(object.stateDirectory, `${pointer}/stateDirectory`),
      unpackedSize: this.positiveInteger(object.unpackedSize, `${pointer}/unpackedSize`),
      withdrawn: object.withdrawn === null ? null : this.withdrawal(object.withdrawn, `${pointer}/withdrawn`),
      review: null,
    };
    if (object.review !== null) this.refuse(`${pointer}/review`, "not the value allowed");
    return row;
  }

  /** The `{ "<name>": { "<version>": <item> } }` object at `pointer`, each item read by `item`. */
  byNameAndVersion<T>(
    value: unknown,
    pointer: string,
    item: (value: unknown, pointer: string) => T,
  ): Record<string, Record<string, T>> {
    const packages = this.object(value, pointer);
    const read: Record<string, Record<string, T>> = {};
    for (const name of Object.keys(packages)) {
      const at = `${pointer}/${pointerToken(name)}`;
      if (!isProviderPackageName(name)) this.refuse(at, "outside the scope");
      const versions = this.object(packages[name], at);
      if (Object.keys(versions).length === 0) this.refuse(at, "too few");
      read[name] = {};
      for (const version of Object.keys(versions)) {
        const versionAt = `${at}/${pointerToken(version)}`;
        if (!isExactVersion(version)) this.refuse(versionAt, "not of its pattern");
        read[name][version] = item(versions[version], versionAt);
      }
    }
    return read;
  }
}

/** `key` as one reference token of a JSON pointer (RFC 6901). */
function pointerToken(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function oneLine(maxLength: number): (text: string) => boolean {
  return (text) => text.length <= maxLength && ONE_LINE.test(text);
}

function isProviderPackageName(name: string): boolean {
  return name.length <= PACKAGE_NAME_MAX_LENGTH && PROVIDER_NAME.test(name) && !NOT_PROVIDER_PACKAGES.includes(name);
}

export function isExactVersion(version: string): boolean {
  return version.length <= VERSION_MAX_LENGTH && EXACT_VERSION.test(version);
}

/** The JSON value in `text`, or the refusal `not JSON`. */
export function parse(text: string, reader: Reader): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return reader.refuse("", "not JSON");
  }
}

/** The catalog in `text`, read as Studio's reader reads it; `source` names it in a refusal. */
export function readCatalog(text: string, source: string): Catalog {
  const reader = new Reader(source);
  const document = reader.closed(parse(text, reader), TOP_KEYS, "");
  if (document.schema !== CATALOG_SCHEMA) reader.refuse("/schema", "not the value allowed");
  return {
    sequence: reader.positiveInteger(document.sequence, "/sequence"),
    packages: reader.byNameAndVersion(document.packages, "/packages", (value, pointer) => reader.row(value, pointer)),
  };
}

/** The withdrawals in `text`: `{ "<name>": { "<version>": { "reason", "advisory" } } }`. */
export function readWithdrawals(text: string, source: string): Withdrawals {
  const reader = new Reader(source);
  return reader.byNameAndVersion(parse(text, reader), "", (value, pointer) => reader.withdrawal(value, pointer));
}

/**
 * The row of a provider version, `source` as `<name>@<version>`, from its manifest (`contract`, the engine ids in its
 * order, whether `runtime` declares `native` and `stateDirectory`) and from the tarball the release publishes (its
 * integrity and unpacked size).
 */
export function catalogRow(
  source: string,
  manifest: Json,
  pack: { integrity: string; unpackedSize: number },
): CatalogRow {
  const reader = new Reader(`the row of ${source}`);
  const runtime = reader.object(manifest.runtime, "/runtime");
  const engines = Array.isArray(manifest.engines)
    ? manifest.engines.map((engine: unknown, index) => reader.object(engine, `/engines/${index}`).id)
    : manifest.engines;
  return {
    integrity: reader.text(pack.integrity, "/integrity", (text) => INTEGRITY.test(text)),
    contract: reader.text(manifest.contract, "/contract", (text) => CONTRACT.test(text)),
    engines: reader.engines(engines, "/engines"),
    native: runtime.native !== undefined,
    stateDirectory: runtime.stateDirectory !== undefined,
    unpackedSize: reader.positiveInteger(pack.unpackedSize, "/unpackedSize"),
    withdrawn: null,
    review: null,
  };
}

/** Whether two rows state the same version's facts, its withdrawal aside. */
function sameFacts(a: CatalogRow, b: CatalogRow): boolean {
  return (
    a.integrity === b.integrity &&
    a.contract === b.contract &&
    a.engines.length === b.engines.length &&
    a.engines.every((engine, index) => engine === b.engines[index]) &&
    a.native === b.native &&
    a.stateDirectory === b.stateDirectory &&
    a.unpackedSize === b.unpackedSize
  );
}

function sameWithdrawal(a: CatalogWithdrawal | null, b: CatalogWithdrawal | null): boolean {
  return a === null || b === null ? a === b : a.reason === b.reason && a.advisory === b.advisory;
}

/** Every row of `catalog`, as name, version and row. */
function rowsOf(catalog: Catalog): AddedRow[] {
  return Object.entries(catalog.packages).flatMap(([name, versions]) =>
    Object.entries(versions).map(([version, row]) => ({ name, version, row })),
  );
}

/** Whether `catalog` holds a row for `name` at `version`. */
export function holdsRow(catalog: Catalog, name: string, version: string): boolean {
  return Object.hasOwn(catalog.packages, name) && Object.hasOwn(catalog.packages[name] ?? {}, version);
}

/**
 * Each of `versions`, the provider versions a release publishes, that `catalog` names in no row of its integrity, as
 * `<name>@<version>`: a release publishes nothing while one is left, so no provider version is published without the
 * catalog row Studio's installer needs.
 */
export function versionsWithoutRow(
  catalog: Catalog,
  versions: readonly { name: string; version: string; integrity: string }[],
): string[] {
  return versions
    .filter(({ name, version, integrity }) => catalog.packages[name]?.[version]?.integrity !== integrity)
    .map(({ name, version }) => `${name}@${version}`);
}

/**
 * The next catalog from the published one (null before the first), the seed, the added rows and the withdrawals, or
 * null when the published catalog already states every row and every withdrawal and `needsChanged` is false; see the
 * module's docblock. Changed needs are a new catalog of the same rows, since `needs.json` is published with it.
 */
export function nextCatalog(input: {
  published: Catalog | null;
  seed: Catalog;
  added: readonly AddedRow[];
  withdrawals: Withdrawals;
  needsChanged: boolean;
}): Catalog | null {
  const { published, seed, added, withdrawals, needsChanged } = input;
  if (published !== null) {
    for (const { name, version, row } of rowsOf(seed)) {
      const held = published.packages[name]?.[version];
      if (held === undefined || !sameFacts(held, row)) {
        throw new Error(
          `${SEED_FILE} states ${name}@${version}, which the published catalog does not hold as it states it: the seed is the base of the first catalog only, so an edit to it changes no later catalog`,
        );
      }
    }
  }
  const base = published ?? seed;
  const packages: Record<string, Record<string, CatalogRow>> = {};
  for (const { name, version, row } of rowsOf(base)) (packages[name] ??= {})[version] = row;
  for (const { name, version, row } of added) {
    const held = packages[name]?.[version];
    if (held !== undefined) {
      if (!sameFacts(held, row)) {
        throw new Error(
          `${name}@${version} is in the catalog with other facts than its tarball's: a published version's row never changes`,
        );
      }
      continue;
    }
    (packages[name] ??= {})[version] = row;
  }
  for (const [name, versions] of Object.entries(withdrawals)) {
    for (const [version, withdrawal] of Object.entries(versions)) {
      const held = packages[name]?.[version];
      if (held === undefined) {
        throw new Error(`${WITHDRAWALS_FILE} withdraws ${name}@${version}, which no catalog row names`);
      }
      (packages[name] as Record<string, CatalogRow>)[version] = { ...held, withdrawn: withdrawal };
    }
  }
  for (const { name, version, row } of rowsOf(base)) {
    if (row.withdrawn !== null && withdrawals[name]?.[version] === undefined) {
      throw new Error(
        `${name}@${version} is withdrawn in the ${published === null ? "seed" : "published catalog"} and ${WITHDRAWALS_FILE} no longer lists it: a release never lifts a withdrawal`,
      );
    }
  }
  if (published === null) return { sequence: seed.sequence, packages };
  const next = { sequence: published.sequence + 1, packages };
  const changed = rowsOf(next).some(({ name, version, row }) => {
    const held = published.packages[name]?.[version];
    return held === undefined || !sameWithdrawal(held.withdrawn, row.withdrawn);
  });
  return changed || needsChanged ? next : null;
}

/** The numeric parts and the pre-release identifiers of an exact version. */
function versionParts(version: string): { numbers: number[]; prerelease: string[] } {
  const match = EXACT_VERSION.exec(version);
  if (match === null) throw new Error(`${version} is not an exact version`);
  return { numbers: [match[1], match[2], match[3]].map(Number), prerelease: match[4]?.split(".") ?? [] };
}

/** Semver precedence of two exact versions, as a sort comparator. */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.numbers[index] ?? 0) - (right.numbers[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return right.prerelease.length - left.prerelease.length;
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const l = left.prerelease[index];
    const r = right.prerelease[index];
    if (l === undefined || r === undefined) return l === undefined ? -1 : 1;
    if (l === r) continue;
    const lNumeric = /^[0-9]+$/.test(l);
    const rNumeric = /^[0-9]+$/.test(r);
    if (lNumeric && rNumeric) return Number(l) - Number(r);
    if (lNumeric !== rNumeric) return lNumeric ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

/**
 * The catalog's text as the release publishes it: names in code unit order, each package's versions in semver order,
 * each row's keys in the schema's order, two-space indented, with a final newline. Read back by `readCatalog`, so the
 * release never publishes a catalog Studio's reader would refuse.
 */
export function catalogText(catalog: Catalog): string {
  const packages: Record<string, Record<string, CatalogRow>> = {};
  for (const name of Object.keys(catalog.packages).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const versions = catalog.packages[name] ?? {};
    packages[name] = {};
    for (const version of Object.keys(versions).sort(compareVersions)) {
      const row = versions[version] as CatalogRow;
      packages[name][version] = Object.fromEntries(ROW_KEYS.map((key) => [key, row[key]])) as unknown as CatalogRow;
    }
  }
  const text = `${JSON.stringify({ schema: CATALOG_SCHEMA, sequence: catalog.sequence, packages }, null, 2)}\n`;
  readCatalog(text, "the catalog the release built");
  return text;
}

/** The catalog's npm version for a sequence: `1.<sequence>.0`. */
export function catalogVersion(sequence: number): string {
  return `1.${sequence}.0`;
}

/** The sequence a catalog version names, or null for any version not of the form `1.<sequence>.0`. */
export function sequenceOfCatalogVersion(version: string): number | null {
  const match = CATALOG_VERSION.exec(version);
  return match === null ? null : Number(match[1]);
}

/** The package.json members the catalog package's published form takes from its source. */
const COPIED_FIELDS = ["description", "license"] as const;

/** Source package.json members a package that holds data only never has. */
const CODE_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "devDependencies",
  "bundleDependencies",
  "bundledDependencies",
  "scripts",
  "bin",
  "main",
  "exports",
] as const;

/**
 * Writes the catalog package's published directory to `out`, which must not exist: `catalog.json`, `products.json` with
 * the text `products`, `needs.json` with the text `needs`, the logos, their sources and the README of `sourceDirectory`, the repository's licence and a
 * package.json of `name`, `version` (`catalogVersion`), `description` and `license` from the source package.json,
 * `repository`, `homepage`, `bugs` and `files`, which names the signature too: it is made over the files written here. A source package.json of another name, or one with a dependency, a
 * script or an entry point, is refused by name.
 */
export function writePublishedCatalog(options: {
  sourceDirectory: string;
  licenseFile: string;
  out: string;
  repositoryUrl: string;
  catalog: Catalog;
  products: string;
  needs: string;
}): void {
  const source = JSON.parse(readFileSync(path.join(options.sourceDirectory, "package.json"), "utf8")) as Json;
  if (source.name !== CATALOG_NAME) {
    throw new Error(`${CATALOG_DIRECTORY}/package.json names ${JSON.stringify(source.name)}, not ${CATALOG_NAME}`);
  }
  for (const field of CODE_FIELDS) {
    if (field in source) {
      throw new Error(`${CATALOG_DIRECTORY}/package.json has ${field}, and the catalog package holds data only`);
    }
  }
  const published: Record<string, unknown> = { name: CATALOG_NAME, version: catalogVersion(options.catalog.sequence) };
  for (const field of COPIED_FIELDS) {
    if (typeof source[field] !== "string") {
      throw new Error(`${CATALOG_DIRECTORY}/package.json has no string "${field}"`);
    }
    published[field] = source[field];
  }
  published.repository = { type: "git", url: options.repositoryUrl, directory: CATALOG_DIRECTORY };
  Object.assign(published, packageLinks(options.repositoryUrl, CATALOG_DIRECTORY));
  published.files = [
    "catalog.json",
    "needs.json",
    "catalog.sigstore.json",
    "products.json",
    "logos",
    "logo-sources.json",
  ];
  if (existsSync(options.out)) throw new Error(`${options.out} already exists`);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(path.join(options.out, "catalog.json"), catalogText(options.catalog));
  writeFileSync(path.join(options.out, "products.json"), options.products);
  writeFileSync(path.join(options.out, "needs.json"), options.needs);
  cpSync(path.join(options.sourceDirectory, "logos"), path.join(options.out, "logos"), { recursive: true });
  for (const file of ["logo-sources.json", "README.md"]) {
    copyFileSync(path.join(options.sourceDirectory, file), path.join(options.out, file));
  }
  copyFileSync(options.licenseFile, path.join(options.out, "LICENSE"));
  writeFileSync(path.join(options.out, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
}

/** The ustar header fields the reader reads: a field's text up to its first NUL. */
function headerText(header: Uint8Array, start: number, end: number): string {
  const text = Buffer.from(header.subarray(start, end)).toString("latin1");
  const nul = text.indexOf("\0");
  return nul === -1 ? text : text.slice(0, nul);
}

/** One entry of a tarball: its path, its ustar type and its bytes. */
interface TarEntry {
  readonly name: string;
  readonly type: string;
  readonly bytes: Uint8Array;
}

/**
 * The entries of the gzipped tarball `tarball`, as npm packs one: ustar headers, a path of the header's prefix and
 * name. A pax or GNU long-name header, which npm writes only for a path too long for ustar, is refused by name.
 */
function* entriesOf(tarball: Uint8Array): Generator<TarEntry> {
  const tar = gunzipSync(tarball);
  let at = 0;
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const type = headerText(header, 156, 157);
    if (["x", "g", "L", "K"].includes(type)) {
      throw new Error(
        `the tarball holds an entry of type ${type}, a pax or long-name header, which this reader does not read`,
      );
    }
    const prefix = headerText(header, 345, 500);
    const name = `${prefix === "" ? "" : `${prefix}/`}${headerText(header, 0, 100)}`;
    const size = Number.parseInt(headerText(header, 124, 136).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`the tarball's entry ${name} has no size`);
    yield { name, type, bytes: tar.subarray(at + 512, at + 512 + size) };
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

/** Whether an entry is a regular file. */
function isRegularFile(entry: TarEntry): boolean {
  return entry.type === "0" || entry.type === "";
}

/**
 * The bytes of the regular file at `file` in the gzipped tarball `tarball`. A file the tarball does not hold or holds
 * twice is refused by name.
 */
export function fileInTarball(tarball: Uint8Array, file: string): Uint8Array {
  let found: Uint8Array | undefined;
  for (const entry of entriesOf(tarball)) {
    if (entry.name !== file || !isRegularFile(entry)) continue;
    if (found !== undefined) throw new Error(`the tarball holds ${file} twice`);
    found = entry.bytes;
  }
  if (found === undefined) throw new Error(`the tarball holds no ${file}`);
  return found;
}

/**
 * Every file of the gzipped tarball `tarball` by its path under `package/`, where npm packs a package. An entry of
 * another kind, such as a link, a file held twice and a path that leads out of `package/` are refused by name.
 */
export function filesInTarball(tarball: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const entry of entriesOf(tarball)) {
    if (!isRegularFile(entry)) {
      throw new Error(`the tarball holds ${entry.name}, an entry of type ${entry.type}, and a package holds files`);
    }
    const [top, ...parts] = entry.name.split("/");
    if (top !== "package" || parts.length === 0 || parts.some((part) => /^\.{0,2}$|\\/.test(part))) {
      throw new Error(`the tarball holds ${entry.name}, which is no path under package/`);
    }
    const file = parts.join("/");
    if (files.has(file)) throw new Error(`the tarball holds ${entry.name} twice`);
    files.set(file, entry.bytes);
  }
  return files;
}
