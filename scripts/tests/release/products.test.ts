/**
 * The published list of engines and compatible products (scripts/release/products.ts): the rows and the text the
 * release publishes, the hand-written facts it reads and every way they are refused, the record that keeps an id for
 * ever, the README's list, and the repository's own files held to all of them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Catalog, CatalogRow } from "../../release/catalog";
import { GENERIC_ICON, genericIcon, LOGO_SOURCES_FILE, LOGOS_DIRECTORY, readLogoSources } from "../../release/logos";
import {
  CATEGORIES,
  factsText,
  idRecordProblems,
  idRecordText,
  listedProviders,
  nextIdRecord,
  packageList,
  PRODUCT_FACTS_FILE,
  PRODUCT_IDS_FILE,
  type Provider,
  productRows,
  productsText,
  publishedRows,
  readIdRecord,
  readProductFacts,
  withPackageList,
  workspaceProviders,
} from "../../release/products";
import { main } from "../../write-products";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const STORE = "@libredb/provider-store";
const WIRE = "@libredb/provider-wire";

const ICON = { presentation: { icon: { shapes: [{ path: { d: "M1 1h2" } }] } } };

/** A provider of two engines, the first with a compatible product and a version tested twice. */
const STORE_PROVIDER: Provider = {
  package: STORE,
  directory: "providers/store",
  version: "1.2.3",
  manifest: {
    engines: [
      { id: "store", displayName: "Store", location: "external", ...ICON },
      { id: "storetable", displayName: "Store (table model)", location: "embedded", ...ICON },
    ],
    compatibility: [
      { engine: "store", product: "Store", tested: [{ version: "2.0" }, { version: "2.0" }, { version: "1.0" }] },
      { engine: "storetable", product: "Store (table model)", tested: [{ version: "2.0" }] },
      { engine: "store", product: "Other Store", tested: [{ version: "7" }] },
      { engine: "store", product: "Store", tested: [{ version: "0.9" }] },
    ],
  },
};

/** A provider whose engine itself was not run, only a product that speaks its protocol. */
const WIRE_PROVIDER: Provider = {
  package: WIRE,
  directory: "providers/wire",
  version: "0.1.0",
  manifest: {
    engines: [{ id: "wire", displayName: "Wire", location: "external", ...ICON }],
    compatibility: [{ engine: "wire", product: "Wire Broker", tested: [{ version: "3.1" }] }],
  },
};

const PROVIDERS = [STORE_PROVIDER, WIRE_PROVIDER];

const FACTS = `{
  "@libredb/provider-store": {
    "Other Store": { "category": "Search", "id": "other-store" },
    "Store": { "category": "SQL" },
    "Store (table model)": { "category": "Time-series" }
  },
  "@libredb/provider-wire": {
    "Wire": { "category": "Streaming" },
    "Wire Broker": { "category": "Streaming", "id": "wire-broker" }
  }
}
`;

const PUBLISHED = `{
  "schema": "libredb.provider-products/1",
  "products": [
    {
      "id": "store",
      "name": "Store",
      "kind": "engine",
      "engine": "store",
      "category": "SQL",
      "package": "@libredb/provider-store",
      "version": "1.2.3",
      "location": "external",
      "tested": [
        "2.0",
        "1.0",
        "0.9"
      ],
      "logo": "https://cdn.jsdelivr.net/npm/@libredb/provider-catalog@1.7.0/logos/store.svg"
    },
    {
      "id": "other-store",
      "name": "Other Store",
      "kind": "compatible",
      "engine": "store",
      "category": "Search",
      "package": "@libredb/provider-store",
      "version": "1.2.3",
      "location": "external",
      "tested": [
        "7"
      ],
      "logo": null
    },
    {
      "id": "storetable",
      "name": "Store (table model)",
      "kind": "engine",
      "engine": "storetable",
      "category": "Time-series",
      "package": "@libredb/provider-store",
      "version": "1.2.3",
      "location": "embedded",
      "tested": [
        "2.0"
      ],
      "logo": "https://cdn.jsdelivr.net/npm/@libredb/provider-catalog@1.7.0/logos/storetable.png"
    },
    {
      "id": "wire",
      "name": "Wire",
      "kind": "engine",
      "engine": "wire",
      "category": "Streaming",
      "package": "@libredb/provider-wire",
      "version": "0.1.0",
      "location": "external",
      "tested": [],
      "logo": "https://cdn.jsdelivr.net/npm/@libredb/provider-catalog@1.7.0/logos/wire.svg"
    },
    {
      "id": "wire-broker",
      "name": "Wire Broker",
      "kind": "compatible",
      "engine": "wire",
      "category": "Streaming",
      "package": "@libredb/provider-wire",
      "version": "0.1.0",
      "location": "external",
      "tested": [
        "3.1"
      ],
      "logo": null
    }
  ]
}
`;

describe("the published list", () => {
  test("one row for each engine and each compatible product, an engine first, its tested versions once each, its logo or null", () => {
    const logos = new Map([
      ["store", "store.svg"],
      ["storetable", "storetable.png"],
      ["wire", "wire.svg"],
    ]);
    const rows = productRows(PROVIDERS, readProductFacts(FACTS, PROVIDERS));
    expect(productsText(rows, "1.7.0", logos)).toBe(PUBLISHED);
  });

  test("a compatibility entry of an engine the manifest does not declare is refused", () => {
    const astray: Provider = {
      ...WIRE_PROVIDER,
      manifest: {
        ...WIRE_PROVIDER.manifest,
        compatibility: [{ engine: "cable", product: "Cable", tested: [] }],
      },
    };
    expect(() => readProductFacts(FACTS, [STORE_PROVIDER, astray])).toThrow(
      `${WIRE}: compatibility names "Cable" of the engine cable, which the manifest does not declare`,
    );
  });

  test("a published manifest with a product the facts do not hold is refused, as is one that repeats an id", () => {
    const facts = readProductFacts(FACTS, PROVIDERS);
    const engine = { id: "wire", displayName: "Wire", location: "external", ...ICON };
    const withProduct: Provider = {
      ...WIRE_PROVIDER,
      manifest: { engines: [engine], compatibility: [{ engine: "wire", product: "Old Broker", tested: [] }] },
    };
    expect(() => productRows([withProduct], facts)).toThrow(`${PRODUCT_FACTS_FILE}: ${WIRE} has no "Old Broker"`);
    const repeating: Provider = {
      ...WIRE_PROVIDER,
      manifest: { engines: [{ ...engine, id: "store" }], compatibility: [] },
    };
    expect(() => productRows([STORE_PROVIDER, repeating], facts)).toThrow(
      `the id "store" is used twice, by "Store" of ${STORE} and by "Wire" of ${WIRE}`,
    );
  });
});

describe("the rows of published versions", () => {
  const provider = (first: string, second: string): Provider => ({
    ...STORE_PROVIDER,
    manifest: {
      engines: [
        { id: "store", displayName: first, location: "external", ...ICON },
        { id: "storetable", displayName: second, location: "external", ...ICON },
      ],
      compatibility: [],
    },
  });
  const facts = (...names: string[]) => ({
    [STORE]: Object.fromEntries(names.map((name) => [name, { category: "SQL" }])),
  });

  test("an engine renamed since keeps its row, under its published name", () => {
    const repository = productRows([provider("New Store", "Table")], facts("New Store", "Table"));
    const left: string[] = [];
    const rows = publishedRows([provider("Store", "Table")], repository, (reason) => left.push(reason));
    expect(rows.map(({ id, name }) => [id, name])).toEqual([
      ["store", "Store"],
      ["storetable", "Table"],
    ]);
    expect(left).toEqual([]);
  });

  test("an engine that took the name of another gives it neither its id nor its row", () => {
    const repository = productRows([provider("Store (tree)", "Store")], facts("Store (tree)", "Store"));
    const rows = publishedRows([provider("Store", "Store (table)")], repository, () => {});
    expect(rows.map(({ id, engine, name }) => [id, engine, name])).toEqual([
      ["store", "store", "Store"],
      ["storetable", "storetable", "Store (table)"],
    ]);
  });
});

describe("the hand-written facts", () => {
  const cases: [name: string, from: string, to: string, message: string][] = [
    [
      "an engine without an entry",
      '    "Store": { "category": "SQL" },\n',
      "",
      `${STORE} has no "Store": add the line "Store": { "category": "<category>" }`,
    ],
    [
      "a compatible product without an entry",
      '    "Other Store": { "category": "Search", "id": "other-store" },\n',
      "",
      `${STORE} has no "Other Store": add the line "Other Store": { "category": "<category>", "id": "<id>" }`,
    ],
    [
      "a compatible product without an id",
      '"Search", "id": "other-store"',
      '"Search"',
      `${STORE}: "Other Store" has no "id": a compatible product states one`,
    ],
    [
      "an engine whose id is its engine id",
      '{ "category": "SQL" }',
      '{ "category": "SQL", "id": "store" }',
      `${STORE}: "Store" states the id "store", which is its engine id: take the member out, since its absence says so`,
    ],
    [
      "an engine with an id of another form",
      '{ "category": "SQL" }',
      '{ "category": "SQL", "id": "SQL store" }',
      `${STORE}: "Store" has the id "SQL store": write lower case letters, digits and single hyphens between them`,
    ],
    [
      "a product without a category",
      '{ "category": "SQL" }',
      "{}",
      `${STORE}: "Store" has no "category": state one of ${CATEGORIES.join(", ")}`,
    ],
    [
      "a category outside of the list",
      '"category": "SQL"',
      '"category": "Relational"',
      `${STORE}: "Store" has the category "Relational": state one of ${CATEGORIES.join(", ")}`,
    ],
    [
      "an entry without a product",
      '    "Store": { "category": "SQL" },\n',
      '    "Shop": { "category": "SQL", "id": "shop" },\n    "Store": { "category": "SQL" },\n',
      `${STORE}: "Shop" is no engine and no compatible product of its manifest: take the line out`,
    ],
    [
      "a block without a package",
      '  "@libredb/provider-wire": {\n',
      '  "@libredb/provider-void": {},\n  "@libredb/provider-wire": {\n',
      "@libredb/provider-void is no provider package: take its block out",
    ],
    [
      "an id used twice",
      '"id": "wire-broker"',
      '"id": "other-store"',
      `the id "other-store" is used twice, by "Other Store" of ${STORE} and by "Wire Broker" of ${WIRE}`,
    ],
    [
      "an id that is an engine's",
      '"id": "wire-broker"',
      '"id": "store"',
      `the id "store" is used twice, by "Store" of ${STORE} and by "Wire Broker" of ${WIRE}`,
    ],
    ...["Wire-Broker", "wire_broker", "-wire", "wire-", "wire--broker", "wire broker", ""].map(
      (id): [string, string, string, string] => [
        `the id "${id}"`,
        '"id": "wire-broker"',
        `"id": "${id}"`,
        `${WIRE}: "Wire Broker" has the id "${id}": write lower case letters, digits and single hyphens between them`,
      ],
    ),
    [
      "a member it does not know",
      '{ "category": "SQL" }',
      '{ "category": "SQL", "port": 1 }',
      `${STORE}: "Store" has the member "port": it states "category" and "id" alone`,
    ],
    ["an entry that is no object", '{ "category": "SQL" }', '"SQL"', `${STORE}: "Store" is not an object`],
    [
      "a product stated twice, of which a JSON reader keeps the last",
      '    "Store": { "category": "SQL" },\n',
      '    "Store": { "category": "Graph" },\n    "Store": { "category": "SQL" },\n',
      '"Store" is stated twice in one object: take one of the two out',
    ],
    [
      "one of them written with an escape",
      '    "Store": { "category": "SQL" },\n',
      '    "St\\u006fre": { "category": "Graph" },\n    "Store": { "category": "SQL" },\n',
      '"Store" is stated twice in one object: take one of the two out',
    ],
    [
      "a block stated twice",
      '  "@libredb/provider-wire": {\n',
      '  "@libredb/provider-wire": {},\n  "@libredb/provider-wire": {\n',
      '"@libredb/provider-wire" is stated twice in one object: take one of the two out',
    ],
    [
      "a member stated twice",
      '{ "category": "SQL" }',
      '{ "category": "Graph", "category": "SQL" }',
      '"category" is stated twice in one object: take one of the two out',
    ],
    ["a text that is not JSON", '  "@libredb/provider-store": {', "  {", "the document is not JSON"],
  ];
  for (const [name, from, to, message] of cases) {
    test(`${name} is refused, naming what to write where`, () => {
      expect(FACTS).toContain(from);
      expect(() => readProductFacts(FACTS.replace(from, to), PROVIDERS)).toThrow(`${PRODUCT_FACTS_FILE}: ${message}`);
    });
  }

  test("a document, or a block, that is no object is refused", () => {
    expect(() => readProductFacts("[]\n", PROVIDERS)).toThrow(`${PRODUCT_FACTS_FILE}: the document is not an object`);
    expect(() => readProductFacts(`{ "${STORE}": [] }\n`, PROVIDERS)).toThrow(
      `${PRODUCT_FACTS_FILE}: ${STORE} is not an object`,
    );
  });

  test("the order of the lines and the space between them are the command's, and refuse nothing", () => {
    const unordered = `${JSON.stringify(
      Object.fromEntries(Object.entries(JSON.parse(FACTS) as Record<string, unknown>).reverse()),
    )}\n\n`;
    expect(factsText(readProductFacts(unordered, PROVIDERS))).toBe(FACTS);
  });

  test("every problem is named at once", () => {
    const text = FACTS.replace('"SQL"', '"Relational"').replace('"id": "wire-broker"', '"id": "Wire"');
    expect(() => readProductFacts(text, PROVIDERS)).toThrow(/"Relational"[^]*\n[^]*the id "Wire"/);
  });
});

describe("the packages listed", () => {
  function row(withdrawn: CatalogRow["withdrawn"]): CatalogRow {
    return {
      integrity: "sha512-x",
      contract: "0.1",
      engines: ["store"],
      native: false,
      stateDirectory: false,
      unpackedSize: 1,
      withdrawn,
      review: null,
    };
  }

  function catalog(packages: Catalog["packages"]): Catalog {
    return { sequence: 1, packages };
  }

  test("a version with a row that is not withdrawn is listed", () => {
    const both = catalog({ [STORE]: { "1.2.3": row(null) }, [WIRE]: { "0.1.0": row(null) } });
    expect(listedProviders(both, PROVIDERS)).toEqual({ listed: PROVIDERS, left: [] });
  });

  test("a withdrawn version, one without a row and one never released are left out, each with its reason", () => {
    const fresh = { ...WIRE_PROVIDER, package: "@libredb/provider-fresh", version: "0.0.0" };
    const held = catalog({
      [STORE]: { "1.2.2": row(null), "1.2.3": row({ reason: "broken", advisory: "none" }) },
      [fresh.package]: { "0.0.0": row(null) },
    });
    expect(listedProviders(held, [STORE_PROVIDER, WIRE_PROVIDER, fresh])).toEqual({
      listed: [],
      left: [
        `${STORE}@1.2.3 is withdrawn`,
        `${WIRE}@0.1.0 has no row in the catalog`,
        "@libredb/provider-fresh@0.0.0 is at the version of a package before its first release",
      ],
    });
  });
});

describe("the record of the ids", () => {
  const rows = productRows(PROVIDERS, readProductFacts(FACTS, PROVIDERS));
  const RECORD = {
    "other-store": "Other Store",
    store: "Store",
    storetable: "Store (table model)",
    wire: "Wire",
    "wire-broker": "Wire Broker",
  };

  test("holds every id with its product's name, sorted, and is read back", () => {
    const text = idRecordText(nextIdRecord({}, rows));
    expect(text).toBe(`${JSON.stringify(RECORD, null, 2)}\n`);
    expect(readIdRecord(text)).toEqual(RECORD);
    expect(idRecordProblems(RECORD, rows)).toEqual([]);
  });

  test("an id that is gone, one that names another product and one not recorded are named, and the first two are never written", () => {
    const { wire: _, ...without } = RECORD;
    expect(idRecordProblems(without, rows)).toEqual([
      `${PRODUCT_IDS_FILE} has no "wire" of "Wire": run \`bun run products:write\``,
    ]);
    expect(nextIdRecord(without, rows)).toEqual(RECORD);

    const gone = { ...RECORD, "old-store": "Old Store" };
    const renamed = { ...RECORD, store: "Shop" };
    const goneProblem = `the id "old-store" of "Old Store" is gone, and an id stays for ever: give the product its id again`;
    const renamedProblem = `the id "store" is "Shop" in ${PRODUCT_IDS_FILE} and names "Store" now: an id never passes to another product`;
    expect(idRecordProblems(gone, rows)).toEqual([expect.stringContaining(goneProblem)]);
    expect(idRecordProblems(renamed, rows)).toEqual([expect.stringContaining(renamedProblem)]);
    expect(() => nextIdRecord(gone, rows)).toThrow(goneProblem);
    expect(() => nextIdRecord(renamed, rows)).toThrow(renamedProblem);
  });

  test("a record that is not an object of names is refused", () => {
    for (const text of ["[]", "null", '{ "store": 1 }']) {
      expect(() => readIdRecord(text)).toThrow(`${PRODUCT_IDS_FILE} is not an object of names by id`);
    }
  });
});

const LIST = `- [\`@libredb/provider-store\`](providers/store/): Store, Store (table model)
  - Through Store: Other Store
- [\`@libredb/provider-wire\`](providers/wire/): Wire
  - Through Wire: Wire Broker
`;

describe("the README's list", () => {
  const readme = "# Title\n\n<!-- products:start -->\n\nold\n\n<!-- products:end -->\n\nAfter.\n";

  test("names each package's engines and their compatible products, and no version", () => {
    expect(packageList(PROVIDERS)).toBe(LIST);
    expect(packageList(PROVIDERS.map((provider) => ({ ...provider, version: "9.9.9" })))).toBe(LIST);
  });

  test("stands between the markers, and the rest of the README stays", () => {
    const written = withPackageList(readme, PROVIDERS);
    expect(written).toBe(`# Title\n\n<!-- products:start -->\n\n${LIST}\n<!-- products:end -->\n\nAfter.\n`);
    expect(withPackageList(written, PROVIDERS)).toBe(written);
  });

  test("a README without each marker once, the start first, is refused", () => {
    for (const text of [
      "# Title\n",
      readme.replace("<!-- products:end -->", ""),
      `${readme}<!-- products:start -->\n`,
      "<!-- products:end -->\n<!-- products:start -->\n",
    ]) {
      expect(() => withPackageList(text, PROVIDERS)).toThrow(
        "README.md does not hold <!-- products:start --> and then <!-- products:end -->, each once",
      );
    }
  });
});

describe("the command", () => {
  function write(file: string, text: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  /** A repository of the two providers with `record` as its id record. */
  function plant(record: string): string {
    const root = mkdtempSync(path.join(realpathSync(tmpdir()), "products-"));
    temporaries.push(root);
    for (const { package: name, directory, version, manifest } of PROVIDERS) {
      write(path.join(root, directory, "package.json"), JSON.stringify({ name, version }));
      write(path.join(root, directory, "libredb-provider.json"), JSON.stringify(manifest));
    }
    write(path.join(root, PRODUCT_FACTS_FILE), FACTS);
    write(path.join(root, PRODUCT_IDS_FILE), record);
    write(path.join(root, LOGO_SOURCES_FILE), '{\n  "wire": "https://example.test/brand"\n}\n');
    write(path.join(root, LOGOS_DIRECTORY, "wire.png"), "the logo of Wire");
    write(path.join(root, "README.md"), "<!-- products:start -->\n<!-- products:end -->\n");
    return root;
  }

  /** The Store package without Other Store, which has become the engine `other` of a package of its own. */
  function giveOtherStoreItsOwnEngine(root: string): void {
    const { manifest } = STORE_PROVIDER;
    write(
      path.join(root, "providers/store/libredb-provider.json"),
      JSON.stringify({
        ...manifest,
        compatibility: manifest.compatibility.filter(({ product }) => product !== "Other Store"),
      }),
    );
    write(path.join(root, "providers/other/package.json"), '{ "name": "@libredb/provider-other", "version": "0.1.0" }');
    write(
      path.join(root, "providers/other/libredb-provider.json"),
      JSON.stringify({
        engines: [{ id: "other", displayName: "Other Store", location: "external", ...ICON }],
        compatibility: [],
      }),
    );
  }

  function run(argv: readonly string[], root: string): { code: number; lines: string[] } {
    const lines: string[] = [];
    return { code: main(argv, root, (line) => lines.push(line)), lines };
  }

  test("writes the record, the README's list and the icon of each engine without a logo, and no logo that is there", () => {
    const root = plant("{}\n");
    expect(workspaceProviders(root)).toEqual(PROVIDERS);

    expect(run([], root)).toEqual({
      code: 0,
      lines: [
        `drew ${LOGOS_DIRECTORY}/store.svg`,
        `drew ${LOGOS_DIRECTORY}/storetable.svg`,
        `wrote ${PRODUCT_FACTS_FILE}, ${PRODUCT_IDS_FILE} and the list of README.md`,
      ],
    });
    expect(readdirSync(path.join(root, LOGOS_DIRECTORY)).sort()).toEqual(["store.svg", "storetable.svg", "wire.png"]);
    expect(readFileSync(path.join(root, LOGOS_DIRECTORY, "wire.png"), "utf8")).toBe("the logo of Wire");
    expect(readFileSync(path.join(root, LOGOS_DIRECTORY, "store.svg"), "utf8")).toBe(
      genericIcon(STORE_PROVIDER.manifest.engines[0] as (typeof STORE_PROVIDER.manifest.engines)[number]),
    );
    expect(readLogoSources(readFileSync(path.join(root, LOGO_SOURCES_FILE), "utf8"))).toEqual({
      store: GENERIC_ICON,
      storetable: GENERIC_ICON,
      wire: "https://example.test/brand",
    });

    expect(Object.keys(readIdRecord(readFileSync(path.join(root, PRODUCT_IDS_FILE), "utf8")))).toHaveLength(5);
    expect(readFileSync(path.join(root, "README.md"), "utf8")).toContain(LIST);
  });

  test("writes the facts in their form, and nothing while one is stated twice", () => {
    const root = plant("{}\n");
    const file = path.join(root, PRODUCT_FACTS_FILE);
    const line = '    "Store": { "category": "SQL" },\n';
    write(file, FACTS.replace(line, "").replace('    "Store (table model)"', `${line}\n    "Store (table model)"`));
    expect(run([], root).code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(FACTS);

    const twice = FACTS.replace(line, `    "Store": { "category": "Graph" },\n${line}`);
    write(file, twice);
    expect(run([], root).code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(twice);
  });

  test("a compatible product that gets an engine of its own keeps its id, its line of the record and its logo", () => {
    const root = plant("{}\n");
    write(path.join(root, LOGOS_DIRECTORY, "other-store.svg"), "the logo of Other Store");
    write(
      path.join(root, LOGO_SOURCES_FILE),
      '{\n  "other-store": "https://example.test/other",\n  "wire": "https://example.test/brand"\n}\n',
    );
    expect(run([], root).code).toBe(0);
    const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
    const before = { record: read(PRODUCT_IDS_FILE), files: readdirSync(path.join(root, LOGOS_DIRECTORY)).sort() };

    giveOtherStoreItsOwnEngine(root);
    const moved = (id: string): string =>
      FACTS.replace('    "Other Store": { "category": "Search", "id": "other-store" },\n', "").replace(
        '  "@libredb/provider-store"',
        `  "@libredb/provider-other": {\n    "Other Store": { "category": "Search"${id} }\n  },\n  "@libredb/provider-store"`,
      );
    write(path.join(root, PRODUCT_FACTS_FILE), moved(""));
    expect(run([], root)).toEqual({
      code: 1,
      lines: [expect.stringContaining('the id "other-store" of "Other Store" is gone')],
    });

    write(path.join(root, PRODUCT_FACTS_FILE), moved(', "id": "other-store"'));
    expect(run([], root).code).toBe(0);

    expect(read(PRODUCT_IDS_FILE)).toBe(before.record);
    expect(readdirSync(path.join(root, LOGOS_DIRECTORY)).sort()).toEqual(before.files);
    expect(read(`${LOGOS_DIRECTORY}/other-store.svg`)).toBe("the logo of Other Store");
    expect(read(PRODUCT_FACTS_FILE)).toBe(moved(', "id": "other-store"'));
    expect(read("README.md")).toContain("- [`@libredb/provider-other`](providers/other/): Other Store\n");
    const providers = workspaceProviders(root);
    expect(productRows(providers, readProductFacts(read(PRODUCT_FACTS_FILE), providers))[0]).toMatchObject({
      id: "other-store",
      kind: "engine",
      engine: "other",
    });
  });

  test("a recorded id that is gone writes nothing and exits 1; an argument exits 2", () => {
    const root = plant('{ "old": "Old" }\n');

    const refused = run([], root);

    expect(refused.code).toBe(1);
    expect(refused.lines.join("\n")).toContain('the id "old" of "Old" is gone');
    expect(readFileSync(path.join(root, PRODUCT_IDS_FILE), "utf8")).toBe('{ "old": "Old" }\n');
    expect(readFileSync(path.join(root, "README.md"), "utf8")).not.toContain(STORE);
    expect(readdirSync(path.join(root, LOGOS_DIRECTORY))).toEqual(["wire.png"]);
    expect(run(["--check"], root)).toEqual({ code: 2, lines: ["Usage: bun scripts/write-products.ts"] });
  });
});

describe("the repository", () => {
  const read = (file: string): string => readFileSync(path.join(REPOSITORY_ROOT, file), "utf8");
  const providers = workspaceProviders(REPOSITORY_ROOT);

  test("every engine and every compatible product of every manifest has its category and its id", () => {
    const facts = readProductFacts(read(PRODUCT_FACTS_FILE), providers);
    expect(factsText(facts), `${PRODUCT_FACTS_FILE} is not in its form: run \`bun run products:write\``).toBe(
      read(PRODUCT_FACTS_FILE),
    );
    const rows = productRows(providers, facts);
    expect(rows.filter(({ kind }) => kind === "engine").map(({ id }) => id)).toEqual(
      providers.flatMap(({ manifest }) => manifest.engines.map(({ id }) => id)),
    );
    expect(new Set(rows.map((row) => row.package)).size).toBe(providers.length);
  });

  // The record holds every id of the published list without asking the registry: a release publishes the list from a
  // `main` this test passed on, and it passes only when the record holds exactly the ids the list has.
  test("no id is gone or names another product, and each one is recorded", () => {
    const rows = productRows(providers, readProductFacts(read(PRODUCT_FACTS_FILE), providers));
    expect(idRecordProblems(readIdRecord(read(PRODUCT_IDS_FILE)), rows)).toEqual([]);
    expect(idRecordText(readIdRecord(read(PRODUCT_IDS_FILE)))).toBe(read(PRODUCT_IDS_FILE));
  });

  test("catalog/README.md names every category", () => {
    const line = read("catalog/README.md")
      .split("\n")
      .find((text) => text.startsWith("- `category`"));
    expect(line).toContain(CATEGORIES.map((category) => `\`${category}\``).join(", "));
  });
});
