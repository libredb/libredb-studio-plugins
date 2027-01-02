/**
 * The provider catalog the release builds (scripts/release/catalog.ts): its strict reader, the row a provider package
 * gets from its manifest and its tarball, the next catalog from the published one, the seed, the added rows and the
 * withdrawals, its canonical text, its version, the published directory and the one file the release reads from a
 * published catalog's tarball.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  type Catalog,
  type CatalogRow,
  catalogRow,
  catalogText,
  catalogVersion,
  compareVersions,
  fileInTarball,
  filesInTarball,
  nextCatalog,
  readCatalog,
  readWithdrawals,
  sequenceOfCatalogVersion,
  versionsWithoutRow,
  writePublishedCatalog,
} from "../../release/catalog";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "catalog-"));
  temporaries.push(directory);
  return directory;
}

/** A valid integrity: `sha512-` and the canonical base64 of 64 bytes, the last byte `fill`. */
function integrity(fill: number): string {
  return `sha512-${Buffer.alloc(64, fill).toString("base64")}`;
}

function row(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    integrity: integrity(1),
    contract: "0.1",
    engines: ["redis"],
    native: false,
    stateDirectory: false,
    unpackedSize: 393264,
    withdrawn: null,
    review: null,
    ...overrides,
  };
}

function catalog(sequence: number, packages: Catalog["packages"]): Catalog {
  return { sequence, packages };
}

const REDIS = "@libredb/provider-redis";
const SQLITE = "@libredb/provider-sqlite";

/** A document's text, as the reader receives it. */
function text(document: unknown): string {
  return `${JSON.stringify(document)}\n`;
}

const VALID = {
  schema: "libredb.provider-catalog/1",
  sequence: 14,
  packages: { [REDIS]: { "0.1.4": row() } },
};

describe("the reader", () => {
  test("a valid catalog is read, its rows by name and version", () => {
    expect(readCatalog(text(VALID), "planted")).toEqual(catalog(14, { [REDIS]: { "0.1.4": row() } }));
    expect(readCatalog(text({ ...VALID, packages: {} }), "planted")).toEqual(catalog(14, {}));
    const withdrawn = row({ withdrawn: { reason: "a broken build", advisory: "GHSA-aaaa-bbbb-cccc" } });
    expect(
      readCatalog(text({ ...VALID, packages: { [REDIS]: { "0.1.4": withdrawn } } }), "planted").packages[REDIS]?.[
        "0.1.4"
      ],
    ).toEqual(withdrawn);
  });

  test("every value outside the form Studio's reader admits is refused, naming the source, the pointer and the problem", () => {
    const at = (packages: unknown): unknown => ({ ...VALID, packages });
    const withRow = (value: unknown): unknown => at({ [REDIS]: { "0.1.4": value } });
    const cases: [string, unknown, string][] = [
      ["not json", "{", "planted.json: the document: not JSON"],
      ["a list", [], "planted.json: the document: the wrong type"],
      ["an unknown key", { ...VALID, extra: 1 }, "/extra: an unknown key"],
      ["a missing key", { schema: VALID.schema, sequence: 1 }, "/packages: a missing key"],
      ["another schema", { ...VALID, schema: "libredb.provider-catalog/2" }, "/schema: not the value allowed"],
      ["a zero sequence", { ...VALID, sequence: 0 }, "/sequence: out of range"],
      ["a fractional sequence", { ...VALID, sequence: 1.5 }, "/sequence: out of range"],
      ["a text sequence", { ...VALID, sequence: "1" }, "/sequence: the wrong type"],
      ["packages as a list", at([]), "/packages: the wrong type"],
      [
        "the SDK",
        at({ "@libredb/provider-sdk": { "0.5.0": row() } }),
        "/packages/@libredb~1provider-sdk: outside the scope",
      ],
      [
        "the catalog",
        at({ "@libredb/provider-catalog": { "1.1.0": row() } }),
        "/packages/@libredb~1provider-catalog: outside the scope",
      ],
      [
        "another scope",
        at({ "@other/provider-x": { "1.0.0": row() } }),
        "/packages/@other~1provider-x: outside the scope",
      ],
      ["no version", at({ [REDIS]: {} }), "/packages/@libredb~1provider-redis: too few"],
      [
        "a range",
        at({ [REDIS]: { "^0.1.4": row() } }),
        "/packages/@libredb~1provider-redis/^0.1.4: not of its pattern",
      ],
      ["a row as a list", withRow([]), "/packages/@libredb~1provider-redis/0.1.4: the wrong type"],
      ["an unknown row key", withRow({ ...row(), extra: 1 }), "/0.1.4/extra: an unknown key"],
      ["a missing row key", withRow({ ...row(), review: undefined }), "/0.1.4/review: a missing key"],
      ["a short integrity", withRow(row({ integrity: "sha512-AAAA" })), "/0.1.4/integrity: not of its pattern"],
      ["a sha1 integrity", withRow(row({ integrity: "sha1-AAAA" })), "/0.1.4/integrity: not of its pattern"],
      ["a three-part contract", withRow(row({ contract: "0.1.0" })), "/0.1.4/contract: not of its pattern"],
      ["no engine", withRow(row({ engines: [] })), "/0.1.4/engines: too few"],
      [
        "65 engines",
        withRow(row({ engines: Array.from({ length: 65 }, (_, i) => `e${i}`) })),
        "/0.1.4/engines: too many",
      ],
      ["an upper-case engine", withRow(row({ engines: ["Redis"] })), "/0.1.4/engines/0: not of its pattern"],
      ["a repeated engine", withRow(row({ engines: ["redis", "redis"] })), "/0.1.4/engines/1: a duplicate"],
      ["a text native", withRow({ ...row(), native: "false" }), "/0.1.4/native: the wrong type"],
      ["a null stateDirectory", withRow({ ...row(), stateDirectory: null }), "/0.1.4/stateDirectory: the wrong type"],
      ["a zero unpackedSize", withRow(row({ unpackedSize: 0 })), "/0.1.4/unpackedSize: out of range"],
      [
        "a withdrawal without an advisory",
        withRow({ ...row(), withdrawn: { reason: "x" } }),
        "/0.1.4/withdrawn/advisory: a missing key",
      ],
      [
        "a two-line reason",
        withRow(row({ withdrawn: { reason: "a\nb", advisory: "none" } })),
        "/0.1.4/withdrawn/reason: not of its pattern",
      ],
      [
        "a long advisory",
        withRow(row({ withdrawn: { reason: "x", advisory: "a".repeat(257) } })),
        "/0.1.4/withdrawn/advisory: not of its pattern",
      ],
      ["a review", withRow({ ...row(), review: {} }), "/0.1.4/review: not the value allowed"],
    ];
    for (const [, document, problem] of cases) {
      const bytes = typeof document === "string" ? document : text(document);
      expect(() => readCatalog(bytes, "planted.json")).toThrow("planted.json: ");
      expect(() => readCatalog(bytes, "planted.json")).toThrow(problem);
    }
  });

  test("a reason of 1,024 characters and an advisory of 256 are admitted", () => {
    const longest = row({ withdrawn: { reason: "r".repeat(1024), advisory: "a".repeat(256) } });
    expect(() => readCatalog(text({ ...VALID, packages: { [REDIS]: { "0.1.4": longest } } }), "planted")).not.toThrow();
    const longer = row({ withdrawn: { reason: "r".repeat(1025), advisory: "a" } });
    expect(() => readCatalog(text({ ...VALID, packages: { [REDIS]: { "0.1.4": longer } } }), "planted")).toThrow(
      "planted: /packages/@libredb~1provider-redis/0.1.4/withdrawn/reason: not of its pattern",
    );
  });
});

describe("the withdrawals", () => {
  test("a withdrawal names a provider version with its reason and its advisory", () => {
    const withdrawal = { reason: "published from a broken build", advisory: "GHSA-aaaa-bbbb-cccc" };
    expect(readWithdrawals(text({ [REDIS]: { "0.1.4": withdrawal } }), "withdrawals.json")).toEqual({
      [REDIS]: { "0.1.4": withdrawal },
    });
    expect(readWithdrawals(text({}), "withdrawals.json")).toEqual({});
  });

  test("a withdrawal outside the catalog's forms is refused by its pointer", () => {
    const cases: [unknown, string][] = [
      [[], "withdrawals.json: the document: the wrong type"],
      [{ "@libredb/provider-sdk": {} }, "withdrawals.json: /@libredb~1provider-sdk: outside the scope"],
      [{ [REDIS]: {} }, "withdrawals.json: /@libredb~1provider-redis: too few"],
      [{ [REDIS]: { "0.1": { reason: "x", advisory: "y" } } }, "/@libredb~1provider-redis/0.1: not of its pattern"],
      [{ [REDIS]: { "0.1.4": null } }, "/@libredb~1provider-redis/0.1.4: the wrong type"],
      [{ [REDIS]: { "0.1.4": { reason: "x" } } }, "/@libredb~1provider-redis/0.1.4/advisory: a missing key"],
      [
        { [REDIS]: { "0.1.4": { reason: "", advisory: "y" } } },
        "/@libredb~1provider-redis/0.1.4/reason: not of its pattern",
      ],
    ];
    for (const [document, problem] of cases) {
      expect(() => readWithdrawals(text(document), "withdrawals.json")).toThrow(problem);
    }
  });
});

describe("a provider version's row", () => {
  const pack = { integrity: integrity(7), unpackedSize: 1234 };

  test("is read from the manifest and the tarball: contract, engine ids in order, native and stateDirectory", () => {
    expect(
      catalogRow(
        "probe@1.0.0",
        { contract: "0.1", runtime: { entry: "dist/index.mjs" }, engines: [{ id: "influxdb" }, { id: "influxdb3" }] },
        pack,
      ),
    ).toEqual(row({ integrity: integrity(7), unpackedSize: 1234, engines: ["influxdb", "influxdb3"] }));
    const nativeAndState = catalogRow(
      "probe@1.0.0",
      {
        contract: "0.1",
        runtime: { entry: "dist/index.mjs", native: [], stateDirectory: { name: "pki" } },
        engines: [{ id: "opcua" }],
      },
      pack,
    );
    expect([nativeAndState.native, nativeAndState.stateDirectory]).toEqual([true, true]);
  });

  test("a manifest or a pack the catalog cannot state is refused by name", () => {
    const manifest = { contract: "0.1", runtime: { entry: "x.mjs" }, engines: [{ id: "redis" }] };
    expect(() => catalogRow("probe@1.0.0", { ...manifest, contract: "1" }, pack)).toThrow(
      "the row of probe@1.0.0: /contract: not of its pattern",
    );
    expect(() => catalogRow("probe@1.0.0", { ...manifest, engines: [] }, pack)).toThrow("engines: too few");
    expect(() => catalogRow("probe@1.0.0", { ...manifest, engines: [{ id: "Redis" }] }, pack)).toThrow(
      "engines/0: not of its pattern",
    );
    expect(() => catalogRow("probe@1.0.0", { ...manifest, runtime: undefined }, pack)).toThrow(
      "runtime: the wrong type",
    );
    expect(() => catalogRow("probe@1.0.0", manifest, { ...pack, integrity: "sha1-x" })).toThrow(
      "integrity: not of its pattern",
    );
    expect(() => catalogRow("probe@1.0.0", manifest, { ...pack, unpackedSize: 0 })).toThrow(
      "unpackedSize: out of range",
    );
  });
});

describe("the next catalog", () => {
  const seed = catalog(1, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }) } });

  test("with no published catalog, the seed and the added rows are the first catalog, at the seed's sequence", () => {
    const next = nextCatalog({
      published: null,
      seed,
      added: [{ name: REDIS, version: "0.1.4", row: row() }],
      withdrawals: {},
      needsChanged: false,
    });
    expect(next).toEqual(catalog(1, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }), "0.1.4": row() } }));
  });

  test("after a published catalog, its rows and the added ones are the next catalog, one sequence higher", () => {
    const published = catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }) } });
    const next = nextCatalog({
      published,
      seed,
      added: [{ name: SQLITE, version: "0.1.0", row: row({ engines: ["sqlite"] }) }],
      withdrawals: {},
      needsChanged: false,
    });
    expect(next?.sequence).toBe(5);
    expect(Object.keys(next?.packages ?? {})).toEqual([REDIS, SQLITE]);
  });

  test("no added row and no new withdrawal is no new catalog", () => {
    const published = catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }) } });
    expect(nextCatalog({ published, seed, added: [], withdrawals: {}, needsChanged: false })).toBeNull();
    expect(
      nextCatalog({
        published,
        seed,
        added: [{ name: REDIS, version: "0.1.3", row: row({ integrity: integrity(3) }) }],
        withdrawals: {},
        needsChanged: false,
      }),
    ).toBeNull();
  });

  test("needs that changed alone are the next catalog, with the same rows one sequence higher", () => {
    const published = catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }) } });
    expect(nextCatalog({ published, seed, added: [], withdrawals: {}, needsChanged: true })).toEqual(
      catalog(5, published.packages),
    );
  });

  test("an added row for a version the catalog holds with other facts is refused: a version's bytes never change", () => {
    const published = catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }) } });
    expect(() =>
      nextCatalog({
        published,
        seed,
        added: [{ name: REDIS, version: "0.1.3", row: row({ integrity: integrity(9) }) }],
        withdrawals: {},
        needsChanged: false,
      }),
    ).toThrow(
      "@libredb/provider-redis@0.1.3 is in the catalog with other facts than its tarball's: a published version's row never changes",
    );
  });

  test("a seed row the published catalog does not hold as the seed states it is refused, since the seed no longer decides", () => {
    for (const published of [catalog(4, {}), catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(4) }) } })]) {
      expect(() => nextCatalog({ published, seed, added: [], withdrawals: {}, needsChanged: false })).toThrow(
        "catalog/seed.json states @libredb/provider-redis@0.1.3, which the published catalog does not hold as it states it: the seed is the base of the first catalog only, so an edit to it changes no later catalog",
      );
    }
    const withdrawnSince = catalog(4, {
      [REDIS]: { "0.1.3": row({ integrity: integrity(3), withdrawn: { reason: "x", advisory: "none" } }) },
    });
    expect(() =>
      nextCatalog({
        published: withdrawnSince,
        seed,
        added: [],
        withdrawals: { [REDIS]: { "0.1.3": { reason: "x", advisory: "none" } } },
        needsChanged: false,
      }),
    ).not.toThrow();
  });

  test("a withdrawal marks its row, and only a changed withdrawal makes a new catalog", () => {
    const published = catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(3) }) } });
    const withdrawal = { reason: "published from a broken build", advisory: "GHSA-aaaa-bbbb-cccc" };
    const next = nextCatalog({
      published,
      seed,
      added: [],
      withdrawals: { [REDIS]: { "0.1.3": withdrawal } },
      needsChanged: false,
    });
    expect(next).toEqual(catalog(5, { [REDIS]: { "0.1.3": row({ integrity: integrity(3), withdrawn: withdrawal }) } }));
    expect(
      nextCatalog({
        published: next,
        seed,
        added: [],
        withdrawals: { [REDIS]: { "0.1.3": withdrawal } },
        needsChanged: false,
      }),
    ).toBeNull();
    const reworded = { ...withdrawal, reason: "published from a broken build, see the advisory" };
    expect(
      nextCatalog({
        published: next,
        seed,
        added: [],
        withdrawals: { [REDIS]: { "0.1.3": reworded } },
        needsChanged: false,
      })?.packages[REDIS]?.["0.1.3"]?.withdrawn,
    ).toEqual(reworded);
  });

  test("a withdrawal may name a version added in the same release", () => {
    const withdrawal = { reason: "x", advisory: "none" };
    const next = nextCatalog({
      published: null,
      seed,
      added: [{ name: REDIS, version: "0.1.4", row: row() }],
      withdrawals: { [REDIS]: { "0.1.4": withdrawal } },
      needsChanged: false,
    });
    expect(next?.packages[REDIS]?.["0.1.4"]?.withdrawn).toEqual(withdrawal);
  });

  test("a withdrawal of a version no row names is refused", () => {
    expect(() =>
      nextCatalog({
        published: null,
        seed,
        added: [],
        withdrawals: { [SQLITE]: { "0.1.0": { reason: "x", advisory: "none" } } },
        needsChanged: false,
      }),
    ).toThrow("catalog/withdrawals.json withdraws @libredb/provider-sqlite@0.1.0, which no catalog row names");
  });

  test("a withdrawal the published catalog holds and withdrawals.json no longer lists is refused: a release never lifts one", () => {
    const withdrawal = { reason: "x", advisory: "none" };
    const published = catalog(4, { [REDIS]: { "0.1.3": row({ integrity: integrity(3), withdrawn: withdrawal }) } });
    expect(() => nextCatalog({ published, seed, added: [], withdrawals: {}, needsChanged: false })).toThrow(
      "@libredb/provider-redis@0.1.3 is withdrawn in the published catalog and catalog/withdrawals.json no longer lists it: a release never lifts a withdrawal",
    );
  });
});

describe("the versions a catalog names no row of", () => {
  test("a version with no row, or with a row of another integrity, is named; one with its row is not", () => {
    const document = catalog(2, { [REDIS]: { "0.1.4": row() } });
    expect(
      versionsWithoutRow(document, [
        { name: REDIS, version: "0.1.4", integrity: integrity(1) },
        { name: REDIS, version: "0.1.5", integrity: integrity(1) },
        { name: SQLITE, version: "0.1.0", integrity: integrity(1) },
      ]),
    ).toEqual(["@libredb/provider-redis@0.1.5", "@libredb/provider-sqlite@0.1.0"]);
    expect(versionsWithoutRow(document, [{ name: REDIS, version: "0.1.4", integrity: integrity(2) }])).toEqual([
      "@libredb/provider-redis@0.1.4",
    ]);
  });
});

describe("the catalog's text and version", () => {
  // Every released Studio reads this file as a closed document, so not a byte of its form may change.
  test("the text of a catalog is this one, byte for byte", () => {
    const withdrawn = { reason: "It reads too much.", advisory: "none" };
    expect(catalogText(catalog(7, { [REDIS]: { "0.1.3": row({ withdrawn }) } }))).toBe(`{
  "schema": "libredb.provider-catalog/1",
  "sequence": 7,
  "packages": {
    "@libredb/provider-redis": {
      "0.1.3": {
        "integrity": "${integrity(1)}",
        "contract": "0.1",
        "engines": [
          "redis"
        ],
        "native": false,
        "stateDirectory": false,
        "unpackedSize": 393264,
        "withdrawn": {
          "reason": "It reads too much.",
          "advisory": "none"
        },
        "review": null
      }
    }
  }
}
`);
  });

  test("names in code unit order, versions in semver order, each row's keys in the schema's order", () => {
    const unordered = catalog(2, {
      [SQLITE]: { "0.1.0": row({ engines: ["sqlite"] }) },
      [REDIS]: { "0.1.10": row(), "0.1.2": row(), "0.1.2-rc.1": row(), "0.1.1": row() },
    });
    const written = catalogText(unordered);
    const parsed = JSON.parse(written);
    expect(Object.keys(parsed)).toEqual(["schema", "sequence", "packages"]);
    expect(Object.keys(parsed.packages)).toEqual([REDIS, SQLITE]);
    expect(Object.keys(parsed.packages[REDIS])).toEqual(["0.1.1", "0.1.2-rc.1", "0.1.2", "0.1.10"]);
    expect(Object.keys(parsed.packages[REDIS]["0.1.1"])).toEqual([
      "integrity",
      "contract",
      "engines",
      "native",
      "stateDirectory",
      "unpackedSize",
      "withdrawn",
      "review",
    ]);
    expect(written.endsWith("}\n")).toBe(true);
    expect(readCatalog(written, "written")).toEqual(unordered);
  });

  test("semver order: numeric parts by number, a pre-release before its release, its identifiers numeric before text", () => {
    const sorted = [
      "1.0.0",
      "0.10.0",
      "0.2.0",
      "1.0.0-rc.1",
      "1.0.0-alpha",
      "1.0.0-alpha.2",
      "1.0.0-alpha.10",
      "1.0.0-alpha.beta",
    ].sort(compareVersions);
    expect(sorted).toEqual([
      "0.2.0",
      "0.10.0",
      "1.0.0-alpha",
      "1.0.0-alpha.2",
      "1.0.0-alpha.10",
      "1.0.0-alpha.beta",
      "1.0.0-rc.1",
      "1.0.0",
    ]);
  });

  test("the catalog's version is 1.<sequence>.0, and only that form is read back as a sequence", () => {
    expect(catalogVersion(1)).toBe("1.1.0");
    expect(catalogVersion(14)).toBe("1.14.0");
    expect(sequenceOfCatalogVersion("1.14.0")).toBe(14);
    for (const version of ["0.0.0-stage", "1.0.0", "1.14.1", "2.1.0", "1.01.0", "1.1.0-rc.1"]) {
      expect(sequenceOfCatalogVersion(version)).toBeNull();
    }
  });
});

describe("the published directory", () => {
  function plantSource(manifest: Record<string, unknown>): string {
    const source = temporary();
    writeFileSync(path.join(source, "package.json"), `${JSON.stringify(manifest)}\n`);
    writeFileSync(path.join(source, "README.md"), "# catalog\n");
    writeFileSync(path.join(source, "logo-sources.json"), '{ "redis": "a page" }\n');
    mkdirSync(path.join(source, "logos"));
    writeFileSync(path.join(source, "logos", "redis.svg"), "<svg/>");
    writeFileSync(path.join(source, "seed.json"), "{}\n");
    writeFileSync(path.join(source, "withdrawals.json"), "{}\n");
    return source;
  }

  const SOURCE = {
    name: "@libredb/provider-catalog",
    description: "The catalog.",
    license: "MIT",
    private: true,
  };

  test("holds catalog.json, products.json, the logos and their sources, the README, the licence and a package.json with no dependency and no script", () => {
    const source = plantSource(SOURCE);
    const license = path.join(temporary(), "LICENSE");
    writeFileSync(license, "MIT License\n");
    const out = path.join(temporary(), "package");
    const document = catalog(3, { [REDIS]: { "0.1.4": row() } });

    writePublishedCatalog({
      sourceDirectory: source,
      licenseFile: license,
      out,
      repositoryUrl: "git+https://github.com/libredb/libredb-studio-plugins.git",
      catalog: document,
      products: '{ "products": [] }\n',
    });

    expect(readdirSync(out, { recursive: true }).sort()).toEqual([
      "LICENSE",
      "README.md",
      "catalog.json",
      "logo-sources.json",
      "logos",
      path.join("logos", "redis.svg"),
      "package.json",
      "products.json",
    ]);
    expect(JSON.parse(readFileSync(path.join(out, "package.json"), "utf8"))).toEqual({
      name: "@libredb/provider-catalog",
      version: "1.3.0",
      description: "The catalog.",
      license: "MIT",
      repository: {
        type: "git",
        url: "git+https://github.com/libredb/libredb-studio-plugins.git",
        directory: "catalog",
      },
      homepage: "https://github.com/libredb/libredb-studio-plugins/tree/main/catalog",
      bugs: "https://github.com/libredb/libredb-studio-plugins/issues",
      files: ["catalog.json", "products.json", "logos", "logo-sources.json"],
    });
    expect(readFileSync(path.join(out, "catalog.json"), "utf8")).toBe(catalogText(document));
    expect(readFileSync(path.join(out, "products.json"), "utf8")).toBe('{ "products": [] }\n');
  });

  test("a source package.json of another name, with a dependency or a script, is refused by name", () => {
    const license = path.join(temporary(), "LICENSE");
    writeFileSync(license, "MIT License\n");
    const cases: [Record<string, unknown>, string][] = [
      [
        { ...SOURCE, name: "@libredb/provider-other" },
        'catalog/package.json names "@libredb/provider-other", not @libredb/provider-catalog',
      ],
      [
        { ...SOURCE, dependencies: { a: "1.0.0" } },
        "catalog/package.json has dependencies, and the catalog package holds data only",
      ],
      [
        { ...SOURCE, scripts: { postinstall: "x" } },
        "catalog/package.json has scripts, and the catalog package holds data only",
      ],
      [{ ...SOURCE, description: undefined }, 'catalog/package.json has no string "description"'],
    ];
    for (const [manifest, message] of cases) {
      expect(() =>
        writePublishedCatalog({
          sourceDirectory: plantSource(manifest),
          licenseFile: license,
          out: path.join(temporary(), "package"),
          repositoryUrl: "git+https://example.test/planted.git",
          catalog: catalog(1, {}),
          products: "{}\n",
        }),
      ).toThrow(message);
    }
  });
});

describe("a file in a tarball", () => {
  /** One ustar header block for a regular file or a typed entry. */
  function header(name: string, size: number, type = "0"): Buffer {
    const block = Buffer.alloc(512);
    block.write(name, 0, "latin1");
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
    block.write(type, 156, "latin1");
    block.write("ustar\u000000", 257, "latin1");
    return block;
  }

  function entry(name: string, body: string, type = "0"): Buffer {
    const bytes = Buffer.from(body, "utf8");
    const padding = Buffer.alloc((512 - (bytes.length % 512)) % 512);
    return Buffer.concat([header(name, bytes.length, type), bytes, padding]);
  }

  function tarball(...entries: Buffer[]): Uint8Array {
    return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
  }

  test("the file at its path is answered, from a tarball npm packed", () => {
    const directory = temporary();
    writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "probe-a", version: "1.0.0" })}\n`);
    mkdirSync(path.join(directory, "data"));
    writeFileSync(path.join(directory, "catalog.json"), "{}\n");
    const destination = temporary();
    const packed = spawnSync("npm", ["pack", directory, "--pack-destination", destination, "--ignore-scripts"], {
      encoding: "utf8",
      shell: process.platform === "win32",
    });
    expect(packed.status).toBe(0);
    const [file] = readdirSync(destination);
    const bytes = readFileSync(path.join(destination, String(file)));

    expect(Buffer.from(fileInTarball(bytes, "package/catalog.json")).toString("utf8")).toBe("{}\n");
  });

  test("an absent file, a repeated one and a pax or long-name header are refused by name", () => {
    expect(() => fileInTarball(tarball(entry("package/a.json", "{}")), "package/catalog.json")).toThrow(
      "the tarball holds no package/catalog.json",
    );
    expect(() =>
      fileInTarball(
        tarball(entry("package/catalog.json", "{}"), entry("package/catalog.json", "[]")),
        "package/catalog.json",
      ),
    ).toThrow("the tarball holds package/catalog.json twice");
    for (const type of ["x", "g", "L", "K"]) {
      expect(() =>
        fileInTarball(
          tarball(entry("PaxHeader", "x", type), entry("package/catalog.json", "{}")),
          "package/catalog.json",
        ),
      ).toThrow(
        `the tarball holds an entry of type ${type}, a pax or long-name header, which this reader does not read`,
      );
    }
    expect(
      Buffer.from(fileInTarball(tarball(entry("package/catalog.json", '{"a":1}')), "package/catalog.json")).toString(),
    ).toBe('{"a":1}');
  });

  test("all files are answered by their path under package/, and an entry that is no such file is refused by name", () => {
    const files = filesInTarball(tarball(entry("package/a.json", "{}"), entry("package/logos/b.svg", "<svg/>", "")));
    expect([...files].map(([name, bytes]) => [name, Buffer.from(bytes).toString("utf8")])).toEqual([
      ["a.json", "{}"],
      ["logos/b.svg", "<svg/>"],
    ]);
    const cases: [Buffer[], string][] = [
      [[entry("package/a", "1"), entry("package/a", "2")], "the tarball holds package/a twice"],
      [[entry("package/a", "", "2")], "the tarball holds package/a, an entry of type 2, and a package holds files"],
      [[entry("package/a", "", "1")], "the tarball holds package/a, an entry of type 1, and a package holds files"],
      [[entry("package/", "", "5")], "the tarball holds package/, an entry of type 5, and a package holds files"],
      [[entry("other/a", "1")], "the tarball holds other/a, which is no path under package/"],
      [[entry("/etc/a", "1")], "the tarball holds /etc/a, which is no path under package/"],
      [[entry("package/../../a", "1")], "the tarball holds package/../../a, which is no path under package/"],
      [[entry("package//a", "1")], "the tarball holds package//a, which is no path under package/"],
      [[entry("package/a\\..\\b", "1")], "which is no path under package/"],
    ];
    for (const [entries, message] of cases) expect(() => filesInTarball(tarball(...entries))).toThrow(message);
  });
});
