/**
 * The list of everything the provider packages connect to: `products.json`, the second file of
 * `@libredb/provider-catalog`, one row for each engine and for each compatible product, which the release builds and
 * publishes beside `catalog.json` (catalog.ts).
 *
 *     { "schema": "libredb.provider-products/1", "products": [
 *       { "id", "name", "kind", "engine", "category", "package", "version", "location", "tested", "logo" } ] }
 *
 * It is a file of its own because Studio's reader of `catalog.json` refuses a member it does not know. A reader of this
 * one ignores such a member, as catalog/README.md says, so one can be added later.
 *
 * The rows come from the manifests: an entry of `compatibility` with its engine's display name is the engine itself,
 * any other a compatible product. Two facts stand in no manifest, a product's category and its id where that is not its
 * engine id, and are written by hand in `catalog/product-facts.json`, a block for each package and a line for each
 * product.
 *
 * `logo` is the address of a file the same catalog version holds, or null (logos.ts).
 *
 * An id is for ever, also when a compatible product gets an engine of its own: the engine then states that id, and the
 * member `engine` has its engine id. `catalog/product-ids.json` records each one with its product's name.
 * `bun run products:write` (scripts/write-products.ts) adds the new ones there and writes the list of README.md, which
 * names no version, so a release does not change it. scripts/tests/release/products.test.ts holds all of these files to
 * the manifests.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { providerPackageDirectories } from "../workspace-packages.mjs";
import { CATALOG_DIRECTORY, type Catalog } from "./catalog";
import { logoAddress } from "./logos";

/** The hand-written category of each product, and its id where that is not its engine id. */
export const PRODUCT_FACTS_FILE = `${CATALOG_DIRECTORY}/product-facts.json`;

/** The record of every id and its product's name. */
export const PRODUCT_IDS_FILE = `${CATALOG_DIRECTORY}/product-ids.json`;

const PRODUCTS_SCHEMA = "libredb.provider-products/1";
const WRITE_COMMAND = "bun run products:write";

/** The categories a product can have, the words the website groups the databases by. */
export const CATEGORIES = [
  "SQL",
  "Analytics",
  "Federated",
  "Document",
  "Key-value",
  "Wide-column",
  "Graph",
  "Vector",
  "Search",
  "Time-series",
  "Logs",
  "Streaming",
  "Object store",
  "Industrial",
  "Network",
  "Directory",
  "Platform",
  "Office and CRM",
  "Healthcare",
] as const;

const PRODUCT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The version of a package before its first release; the version pull request raises it. */
const NEVER_RELEASED = "0.0.0";

/** The members of `libredb-provider.json` the list is read from. */
export interface ProductManifest {
  readonly engines: readonly {
    readonly id: string;
    readonly displayName: string;
    readonly location: string;
    readonly presentation: {
      readonly icon: { readonly shapes: readonly Readonly<Record<string, Readonly<Record<string, unknown>>>>[] };
    };
  }[];
  readonly compatibility: readonly {
    readonly engine: string;
    readonly product: string;
    readonly tested: readonly { readonly version: string }[];
  }[];
}

/** A provider package: its name, its directory, its version and its manifest. */
export interface Provider {
  readonly package: string;
  readonly directory: string;
  readonly version: string;
  readonly manifest: ProductManifest;
}

/** The facts of one product that stand in no manifest; an engine without an `id` has its engine id. */
interface ProductFacts {
  readonly category: string;
  readonly id?: string;
}

/** The hand-written facts, by package name, then by product name. */
export type Facts = Readonly<Record<string, Readonly<Record<string, ProductFacts>>>>;

/** One row of the list, without its logo. */
export interface ProductRow {
  readonly id: string;
  readonly name: string;
  readonly kind: "engine" | "compatible";
  readonly engine: string;
  readonly category: string;
  readonly package: string;
  readonly version: string;
  readonly location: string;
  readonly tested: readonly string[];
}

/** Every id the list has ever had, with its product's name. */
export type IdRecord = Readonly<Record<string, string>>;

/** What a manifest states of one product. */
type StatedProduct = Pick<ProductRow, "name" | "kind" | "engine" | "location" | "tested">;

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every provider package under `root`, in the order of its directory. */
export function workspaceProviders(root: string): Provider[] {
  return (providerPackageDirectories(root) as string[]).map((directory) => {
    const read = (file: string): unknown => JSON.parse(readFileSync(path.join(root, directory, file), "utf8"));
    const { name, version } = read("package.json") as { name: string; version: string };
    const { engines, compatibility } = read("libredb-provider.json") as ProductManifest;
    return { package: name, directory, version, manifest: { engines, compatibility } };
  });
}

/** The products a manifest states: each engine in its order, followed by the compatible products it reaches. */
function statedProducts(provider: Provider): StatedProduct[] {
  const { engines, compatibility } = provider.manifest;
  for (const { engine, product } of compatibility) {
    if (!engines.some(({ id }) => id === engine)) {
      throw new Error(
        `${provider.package}: compatibility names "${product}" of the engine ${engine}, which the manifest does not declare`,
      );
    }
  }
  return engines.flatMap(({ id, displayName, location }) => {
    const entries = compatibility.filter(({ engine }) => engine === id);
    const names = [...new Set([displayName, ...entries.map(({ product }) => product)])];
    return names.map((name): StatedProduct => {
      const tested = entries.filter(({ product }) => product === name).flatMap((entry) => entry.tested);
      return {
        name,
        kind: name === displayName ? "engine" : "compatible",
        engine: id,
        location,
        tested: [...new Set(tested.map(({ version }) => version))],
      };
    });
  });
}

/** The problem of a product the facts hold no line for, naming the line to write. */
function missingProblem(provider: Provider, { name, kind }: StatedProduct): string {
  const members = kind === "engine" ? '"category": "<category>"' : '"category": "<category>", "id": "<id>"';
  return `${provider.package} has no ${JSON.stringify(name)}: add the line ${JSON.stringify(name)}: { ${members} }`;
}

/** Each id that more than one of `products` has, with the products that have it. */
function repeatedIds(products: readonly { id: string; name: string; package: string }[]): string[] {
  const first = new Map<string, { name: string; package: string }>();
  return products.flatMap((product) => {
    const other = first.get(product.id);
    if (other === undefined) {
      first.set(product.id, product);
      return [];
    }
    return [
      `the id "${product.id}" is used twice, by "${other.name}" of ${other.package} and by "${product.name}" of ${product.package}`,
    ];
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What is wrong with `facts`, the entry of `product` in the block of `provider`. */
function factProblems(provider: Provider, product: StatedProduct, facts: unknown): string[] {
  const subject = `${provider.package}: ${JSON.stringify(product.name)}`;
  if (!isObject(facts)) return [`${subject} is not an object`];
  const problems = Object.keys(facts)
    .filter((key) => key !== "category" && key !== "id")
    .map((key) => `${subject} has the member ${JSON.stringify(key)}: it states "category" and "id" alone`);
  const oneOf = `state one of ${CATEGORIES.join(", ")}`;
  if (facts.category === undefined) problems.push(`${subject} has no "category": ${oneOf}`);
  else if (!(CATEGORIES as readonly unknown[]).includes(facts.category)) {
    problems.push(`${subject} has the category ${JSON.stringify(facts.category)}: ${oneOf}`);
  }
  if (facts.id === undefined) {
    if (product.kind === "compatible") problems.push(`${subject} has no "id": a compatible product states one`);
  } else if (product.kind === "engine" && facts.id === product.engine) {
    problems.push(
      `${subject} states the id "${facts.id}", which is its engine id: take the member out, since its absence says so`,
    );
  } else if (typeof facts.id !== "string" || !PRODUCT_ID.test(facts.id)) {
    problems.push(
      `${subject} has the id ${JSON.stringify(facts.id)}: write lower case letters, digits and single hyphens between them`,
    );
  }
  return problems;
}

/** The one form of the facts: the packages and each one's products in code unit order, a line for each product. */
export function factsText(facts: Facts): string {
  const blocks = Object.keys(facts)
    .sort(byCodeUnit)
    .map((name) => {
      const products = facts[name] ?? {};
      const lines = Object.keys(products)
        .sort(byCodeUnit)
        .map((product) => {
          const { category, id } = products[product] as ProductFacts;
          const members = [`"category": ${JSON.stringify(category)}`, ...(id === undefined ? [] : [`"id": "${id}"`])];
          return `    ${JSON.stringify(product)}: { ${members.join(", ")} }`;
        });
      return `  ${JSON.stringify(name)}: {\n${lines.join(",\n")}\n  }`;
    });
  return `{\n${blocks.join(",\n")}\n}\n`;
}

/** Each member an object of the JSON `text` states twice, of which a JSON reader keeps the last in silence. */
function repeatedMembers(text: string): string[] {
  const open: Set<string>[] = [];
  const problems: string[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}]/g)) {
    if (token === "{") open.push(new Set());
    else if (token === "}") open.pop();
    else if (token.endsWith(":")) {
      const name = JSON.parse(token.slice(0, -1)) as string;
      const members = open.at(-1);
      if (members?.has(name)) {
        problems.push(`${JSON.stringify(name)} is stated twice in one object: take one of the two out`);
      }
      members?.add(name);
    }
  }
  return problems;
}

/** The facts in `text`, held to `providers`: refused with every problem, each naming what to write where. */
export function readProductFacts(text: string, providers: readonly Provider[]): Facts {
  const refuse = (problems: readonly string[]): never => {
    throw new Error(problems.map((problem) => `${PRODUCT_FACTS_FILE}: ${problem}`).join("\n"));
  };
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return refuse(["the document is not JSON"]);
  }
  if (!isObject(document)) return refuse(["the document is not an object"]);

  const problems = repeatedMembers(text);
  problems.push(
    ...Object.keys(document)
      .filter((name) => !providers.some((provider) => provider.package === name))
      .map((name) => `${name} is no provider package: take its block out`),
  );
  const ids: { id: string; name: string; package: string }[] = [];
  for (const provider of providers) {
    const block = document[provider.package] ?? {};
    if (!isObject(block)) {
      problems.push(`${provider.package} is not an object`);
      continue;
    }
    const products = statedProducts(provider);
    for (const product of products) {
      const facts = block[product.name];
      problems.push(
        ...(facts === undefined ? [missingProblem(provider, product)] : factProblems(provider, product, facts)),
      );
      const stated = isObject(facts) ? facts.id : undefined;
      const id = stated === undefined && product.kind === "engine" ? product.engine : stated;
      if (typeof id === "string") ids.push({ id, name: product.name, package: provider.package });
    }
    for (const name of Object.keys(block)) {
      if (products.some((product) => product.name === name)) continue;
      problems.push(
        `${provider.package}: ${JSON.stringify(name)} is no engine and no compatible product of its manifest: take the line out`,
      );
    }
  }
  problems.push(...repeatedIds(ids));
  return problems.length > 0 ? refuse(problems) : (document as Facts);
}

/** The rows of `providers`, a package after the other; a product without its facts and an id used twice are refused. */
export function productRows(providers: readonly Provider[], facts: Facts): ProductRow[] {
  const rows = providers.flatMap((provider) =>
    statedProducts(provider).map((product): ProductRow => {
      const stated = facts[provider.package]?.[product.name];
      if (stated === undefined) throw new Error(`${PRODUCT_FACTS_FILE}: ${missingProblem(provider, product)}`);
      return row(provider, product, stated.id ?? product.engine, stated.category);
    }),
  );
  const repeated = repeatedIds(rows);
  if (repeated.length > 0) throw new Error(repeated.join("\n"));
  return rows;
}

/**
 * The rows of `published`, the listed packages with the manifests of their published versions. A product's id and its
 * category are those of its row in `repository`, the rows of the repository's own manifests: an engine both declare by
 * its engine id, so a changed name takes no row away and gives none to another engine, and any other product by its
 * name. One the repository has renamed or removed since has no row, and `leaveOut` is told why: its package's next
 * version lists it again, and until then it must not stop the release of another package.
 */
export function publishedRows(
  published: readonly Provider[],
  repository: readonly ProductRow[],
  leaveOut: (reason: string) => void,
): ProductRow[] {
  return published.flatMap((provider) => {
    const rows = repository.filter((one) => one.package === provider.package);
    const engines = rows.filter(
      (one) => one.kind === "engine" && provider.manifest.engines.some(({ id }) => id === one.engine),
    );
    return statedProducts(provider).flatMap((product): ProductRow[] => {
      const own =
        engines.find((one) => product.kind === "engine" && one.engine === product.engine) ??
        rows.find((one) => one.name === product.name && !engines.includes(one));
      if (own !== undefined) return [row(provider, product, own.id, own.category)];
      leaveOut(
        `${provider.package}@${provider.version} names ${JSON.stringify(product.name)}, which the repository has renamed or removed since: release a new version of the package`,
      );
      return [];
    });
  });
}

function row(provider: Provider, product: StatedProduct, id: string, category: string): ProductRow {
  return {
    id,
    name: product.name,
    kind: product.kind,
    engine: product.engine,
    category,
    package: provider.package,
    version: provider.version,
    location: product.location,
    tested: product.tested,
  };
}

/**
 * The text of `products.json` of `rows`, two-space indented, with a final newline, in the catalog of the npm version
 * `catalogVersion`, which holds the files `logos` names by product id.
 */
export function productsText(
  rows: readonly ProductRow[],
  catalogVersion: string,
  logos: ReadonlyMap<string, string>,
): string {
  const products = rows.map((row) => {
    const file = logos.get(row.id);
    return { ...row, logo: file === undefined ? null : logoAddress(catalogVersion, file) };
  });
  return `${JSON.stringify({ schema: PRODUCTS_SCHEMA, products }, null, 2)}\n`;
}

/**
 * The packages the list names beside `catalog`: each one whose version the catalog holds and does not withdraw. The
 * others are answered as sentences for the release's report. A dry run over a branch meets a package at 0.0.0, which
 * nobody can install before the version pull request has given it its first version.
 */
export function listedProviders(
  catalog: Catalog,
  providers: readonly Provider[],
): { readonly listed: readonly Provider[]; readonly left: readonly string[] } {
  const listed: Provider[] = [];
  const left: string[] = [];
  for (const provider of providers) {
    const row = catalog.packages[provider.package]?.[provider.version];
    const subject = `${provider.package}@${provider.version}`;
    if (provider.version === NEVER_RELEASED)
      left.push(`${subject} is at the version of a package before its first release`);
    else if (row === undefined) left.push(`${subject} has no row in the catalog`);
    else if (row.withdrawn !== null) left.push(`${subject} is withdrawn`);
    else listed.push(provider);
  }
  return { listed, left };
}

/** The record in `text`. */
export function readIdRecord(text: string): IdRecord {
  const record: unknown = JSON.parse(text);
  if (!isObject(record) || !Object.values(record).every((name) => typeof name === "string")) {
    throw new Error(`${PRODUCT_IDS_FILE} is not an object of names by id`);
  }
  return record as IdRecord;
}

/** The record's text: a line for each id, in code unit order. */
export function idRecordText(record: IdRecord): string {
  const sorted = Object.entries(record).sort(([a], [b]) => byCodeUnit(a, b));
  return `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`;
}

/** Each recorded id that `rows` lack or give to a product of another name. */
function brokenIds(record: IdRecord, rows: readonly ProductRow[]): string[] {
  const names = new Map(rows.map(({ id, name }) => [id, name]));
  const reviewed = `where the product itself is, change the line of ${PRODUCT_IDS_FILE} by hand in the same pull request`;
  return Object.entries(record).flatMap(([id, name]) => {
    const now = names.get(id);
    if (now === undefined) {
      return [
        `the id "${id}" of "${name}" is gone, and an id stays for ever: give the product its id again, or, ${reviewed}`,
      ];
    }
    return now === name
      ? []
      : [
          `the id "${id}" is "${name}" in ${PRODUCT_IDS_FILE} and names "${now}" now: an id never passes to another product, but ${reviewed}`,
        ];
  });
}

/** What the record and `rows` do not agree on: a broken id, and a new one the command has not recorded. */
export function idRecordProblems(record: IdRecord, rows: readonly ProductRow[]): string[] {
  const unrecorded = rows.filter(({ id }) => !Object.hasOwn(record, id));
  return [
    ...brokenIds(record, rows),
    ...unrecorded.map(({ id, name }) => `${PRODUCT_IDS_FILE} has no "${id}" of "${name}": run \`${WRITE_COMMAND}\``),
  ];
}

/** The record with the ids of `rows` added; a broken id is refused. */
export function nextIdRecord(record: IdRecord, rows: readonly ProductRow[]): IdRecord {
  const broken = brokenIds(record, rows);
  if (broken.length > 0) throw new Error(broken.join("\n"));
  return { ...record, ...Object.fromEntries(rows.map(({ id, name }) => [id, name])) };
}

const LIST_START = "<!-- products:start -->";
const LIST_END = "<!-- products:end -->";

/** README.md's list: each package with its engines, and below it a line for each engine's compatible products. */
export function packageList(providers: readonly Provider[]): string {
  const lines = providers.flatMap((provider) => {
    const products = statedProducts(provider);
    const engines = products.filter(({ kind }) => kind === "engine");
    return [
      `- [\`${provider.package}\`](${provider.directory}/): ${engines.map(({ name }) => name).join(", ")}`,
      ...engines.flatMap(({ name, engine }) => {
        const reached = products.filter((product) => product.kind === "compatible" && product.engine === engine);
        return reached.length === 0
          ? []
          : [`  - Through ${name}: ${reached.map((product) => product.name).join(", ")}`];
      }),
    ];
  });
  return `${lines.join("\n")}\n`;
}

/** `readme` with the list of `providers` between its two markers. */
export function withPackageList(readme: string, providers: readonly Provider[]): string {
  const [before, rest, ...moreStarts] = readme.split(LIST_START);
  const [, after, ...moreEnds] = (rest ?? "").split(LIST_END);
  if (before?.includes(LIST_END) || after === undefined || moreStarts.length > 0 || moreEnds.length > 0) {
    throw new Error(`README.md does not hold ${LIST_START} and then ${LIST_END}, each once`);
  }
  return `${before}${LIST_START}\n\n${packageList(providers)}\n${LIST_END}${after}`;
}
