/**
 * The release script (scripts/release/publish.ts) over a repository planted in a temporary directory: the registry
 * check, the build, the published directory, npm's pack and the guards, the provider catalog it publishes last, and the
 * dry run, which runs everything but the publish. The registry and the publish are injected; the build runs the
 * planted package's build.mjs under node, and the pack runs npm's own `npm pack --json`, offline.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  type Catalog,
  type CatalogRow,
  catalogText,
  fileInTarball,
  filesInTarball,
  readCatalog,
} from "../../release/catalog";
import { logoSourcesText } from "../../release/logos";
import { type NeedsInput, needsText, readNeeds, type StudioRelease, type WorkedOutNeeds } from "../../release/needs";
import { factsText, type ProductRow } from "../../release/products";
import {
  integrityAnswer,
  latestCatalogAnswer,
  main,
  type Npm,
  npmOfVersion,
  npmRegistry,
  type PublishedCatalog,
  packReportAnswer,
  parseReleaseArguments,
  type Registry,
  type ReleaseOptions,
  registryAnswer,
  release,
  sdkVersionsAnswer,
  studioReleasesAnswer,
} from "../../release/publish";

const REPOSITORY_URL = "git+https://example.test/planted.git";

/**
 * Every credential the release takes out of its environment before any build: the npm token, the GitHub token, and
 * the two variables through which a GitHub Actions job with `id-token: write` mints its OIDC token.
 */
const CREDENTIAL_NAMES = [
  "NODE_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
] as const;

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "release-"));
  temporaries.push(directory);
  return directory;
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * A build.mjs that writes dist/index.mjs, THIRD_PARTY_NOTICES.txt and, for a native package, its declared addon under
 * `--outdir`, as a provider's build does; with `fail`, one that exits 3.
 */
function buildScript(options: { native: boolean; fail?: boolean }): string {
  if (options.fail) return "process.exit(3);\n";
  return [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    'const outdir = process.argv[process.argv.indexOf("--outdir") + 1];',
    'mkdirSync(path.join(outdir, "dist", "native"), { recursive: true });',
    'writeFileSync(path.join(outdir, "dist", "index.mjs"), "export {};\\n");',
    'writeFileSync(path.join(outdir, "THIRD_PARTY_NOTICES.txt"), "notices\\n");',
    `writeFileSync(path.join(outdir, "dist", "secrets.txt"), ${JSON.stringify(CREDENTIAL_NAMES)}.map((key) => \`\${key}=\${process.env[key] ?? "absent"}\`).join("\\n"));`,
    options.native ? 'writeFileSync(path.join(outdir, "dist", "native", "planted.node"), "addon");' : "",
    "",
  ].join("\n");
}

/** The engine and the products of a planted manifest: the engine `name`, tested at 1.0, and `others` it reaches. */
function plantedProducts(name: string, others: readonly string[] = []) {
  return {
    engines: [{ id: name, displayName: name.toUpperCase(), location: "external" }],
    compatibility: [name.toUpperCase(), ...others].map((product) => ({
      engine: name,
      product,
      tested: [{ version: "1.0" }],
    })),
  };
}

/** What a repository plants of one provider: native or not, a build that fails, and another version than 0.1.0. */
interface PlantedProvider {
  readonly native: boolean;
  readonly fail?: boolean;
  readonly version?: string;
}

/** A planted provider package `providers/<name>`. */
function plantProvider(root: string, name: string, options: PlantedProvider): void {
  const directory = path.join(root, "providers", name);
  write(
    path.join(directory, "package.json"),
    `${JSON.stringify({
      name: `@libredb/provider-${name}`,
      version: options.version ?? "0.1.0",
      description: `The ${name} provider.`,
      license: "MIT",
      private: true,
      type: "module",
      scripts: { build: "node build.mjs" },
    })}\n`,
  );
  const runtime = options.native
    ? {
        entry: "dist/index.mjs",
        native: [
          {
            package: "planted-native",
            version: "1.2.3",
            targets: [{ os: "linux", cpu: "x64", libc: "glibc", file: "dist/native/planted.node" }],
            nodeApi: 8,
          },
        ],
      }
    : { entry: "dist/index.mjs" };
  write(
    path.join(directory, "libredb-provider.json"),
    `${JSON.stringify({ contract: "0.1", runtime, ...plantedProducts(name) })}\n`,
  );
  write(path.join(directory, "build.mjs"), buildScript(options));
}

const LOGO = '<svg xmlns="http://www.w3.org/2000/svg"/>';

/** The planted catalog's seed and withdrawals. */
interface PlantedCatalog {
  readonly seed?: Catalog;
  readonly withdrawals?: Record<string, Record<string, { reason: string; advisory: string }>>;
  readonly productFacts?: string;
}

/**
 * A planted `catalog/`: its package.json, README, seed (empty unless given), withdrawals (none unless given), product
 * facts (the engine of each of `providers` unless given) and a logo of each of `providers`.
 */
function plantCatalog(root: string, providers: readonly string[], catalog: PlantedCatalog): void {
  const directory = path.join(root, "catalog");
  write(
    path.join(directory, "package.json"),
    `${JSON.stringify({ name: "@libredb/provider-catalog", description: "The catalog.", license: "MIT", private: true })}\n`,
  );
  write(path.join(directory, "README.md"), "# catalog\n");
  write(path.join(directory, "seed.json"), catalogText(catalog.seed ?? { sequence: 1, packages: {} }));
  write(path.join(directory, "withdrawals.json"), `${JSON.stringify(catalog.withdrawals ?? {})}\n`);
  const facts = providers.map((name) => [`@libredb/provider-${name}`, { [name.toUpperCase()]: { category: "SQL" } }]);
  for (const name of providers) write(path.join(directory, "logos", `${name}.svg`), LOGO);
  write(
    path.join(directory, "logo-sources.json"),
    logoSourcesText(Object.fromEntries(providers.map((name) => [name, "a page"]))),
  );
  write(path.join(directory, "product-facts.json"), catalog.productFacts ?? factsText(Object.fromEntries(facts)));
}

/**
 * A planted repository: its root package.json naming the repository's url, its licence, the given providers and its
 * catalog, all in one commit.
 */
function plantRepository(providers: Record<string, PlantedProvider>, catalog: PlantedCatalog = {}): string {
  const root = temporary();
  write(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "planted", private: true, repository: { type: "git", url: REPOSITORY_URL } })}\n`,
  );
  write(path.join(root, "LICENSE"), "MIT License\n");
  for (const [name, options] of Object.entries(providers)) plantProvider(root, name, options);
  plantCatalog(root, Object.keys(providers), catalog);
  commit(root);
  return root;
}

/** Makes the commit of everything in `root`, which a release holds each package's manifest to. */
function commit(root: string): void {
  const settings = [
    "user.name=Planted",
    "user.email=planted@example.test",
    "commit.gpgsign=false",
    "core.autocrlf=false",
  ];
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["commit", "-q", "-m", "planted", "--no-verify"],
  ]) {
    const finished = spawnSync("git", [...settings.flatMap((one) => ["-c", one]), ...args], { cwd: root });
    if (finished.status !== 0) throw new Error(`git ${args[0]} failed: ${finished.stderr}`);
  }
}

/** The signature a planted signer makes. */
const SIGNATURE = '{"planted":"signature"}';

/** What a release asks beside the registry and npm, for a test that is not about it: no need, and a planted signature. */
const STAND_INS = {
  sign: () => SIGNATURE,
  workOutNeeds: (): WorkedOutNeeds => ({ needs: [], members: [], releasedSdk: null }),
};

/** The Studio releases a planted registry holds unless a test names others. */
const STUDIO_RELEASES: readonly StudioRelease[] = [{ version: "2.9.0", sdk: "0.21.0" }];

/** The needs.json of a catalog none of whose versions needs more than the baseline. */
const NO_NEEDS = needsText({ studio: STUDIO_RELEASES, packages: {} });

/** What a planted registry holds besides its versions: their integrities, its latest catalog and Studio's releases. */
interface RegistryHoldings {
  readonly studioReleases?: readonly StudioRelease[];
  /** The latest catalog's needs.json, or null for a catalog from before that file; the Studio releases alone else. */
  readonly needs?: string | null;
  readonly integrities?: Readonly<Record<string, string>>;
  readonly latestCatalog?: Catalog;
  readonly tarballs?: Readonly<Record<string, Uint8Array>>;
}

/**
 * A registry that holds exactly `published`, as `name@version`, whatever npm the release reads, with the integrities,
 * the tarballs and the latest catalog `holdings` names; it answers the integrity or the tarball of any other version
 * with a refusal.
 */
function registry(published: readonly string[], holdings: RegistryHoldings = {}): () => Registry {
  const latest: PublishedCatalog | null =
    holdings.latestCatalog === undefined
      ? null
      : {
          version: `1.${holdings.latestCatalog.sequence}.0`,
          text: catalogText(holdings.latestCatalog),
          needs: holdings.needs === undefined ? NO_NEEDS : holdings.needs,
        };
  return () => ({
    isPublished: (name, version) => published.includes(`${name}@${version}`),
    integrity: (name, version) => {
      const integrity = holdings.integrities?.[`${name}@${version}`];
      if (integrity === undefined) throw new Error(`the planted registry holds no integrity of ${name}@${version}`);
      return integrity;
    },
    tarball: (name, version) => {
      const tarball = holdings.tarballs?.[`${name}@${version}`];
      if (tarball === undefined) throw new Error(`the planted registry holds no tarball of ${name}@${version}`);
      return tarball;
    },
    latestCatalog: () => latest,
    sdkVersions: () => ["0.0.0-stage", "0.22.2", "0.23.0"],
    studioReleases: () => holdings.studioReleases ?? STUDIO_RELEASES,
  });
}

/** The file `file` of the package in the tarball at `tarball`. */
function packedFile(tarball: string, file: string): string {
  return Buffer.from(fileInTarball(readFileSync(tarball), `package/${file}`)).toString("utf8");
}

/** The name of the package in the tarball at `tarball`. */
function packedName(tarball: string): string {
  return JSON.parse(packedFile(tarball, "package.json")).name;
}

/** The integrity npm states of a tarball, its path or its bytes. */
function integrityOf(tarball: string | Uint8Array): string {
  const bytes = typeof tarball === "string" ? readFileSync(tarball) : tarball;
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** A tarball an earlier release published, holding the manifest of the engine `name` and of `others` it reaches. */
function earlierTarball(name: string, others: readonly string[] = []): Uint8Array {
  const body = Buffer.from(JSON.stringify(plantedProducts(name, others)), "utf8");
  const header = Buffer.alloc(512);
  header.write("package/libredb-provider.json", 0, "latin1");
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  header.write("0", 156, "latin1");
  return gzipSync(Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]));
}

/** The rows of `products.json` in the catalog tarball a run published. */
function publishedProducts(tarballs: Record<string, string>): (ProductRow & { readonly logo: string | null })[] {
  return JSON.parse(packedFile(tarballs["@libredb/provider-catalog"] as string, "products.json")).products;
}

interface Run {
  lines: string[];
  published: string[];
  /** Each published tarball, by package name. */
  tarballs: Record<string, string>;
}

async function run(
  root: string,
  options: Partial<Pick<ReleaseOptions, "sign" | "workOutNeeds">> & {
    dryRun: boolean;
    published?: readonly string[];
    changesetsOutput?: string;
    holdings?: RegistryHoldings;
  },
): Promise<Run> {
  const lines: string[] = [];
  const published: string[] = [];
  const tarballs: Record<string, string> = {};
  const kept = temporary();
  await release({
    root,
    ...STAND_INS,
    sign: options.sign ?? STAND_INS.sign,
    workOutNeeds: options.workOutNeeds ?? STAND_INS.workOutNeeds,
    dryRun: options.dryRun,
    registry: registry(options.published ?? [], options.holdings),
    publish: (tarball) => {
      const name = packedName(tarball);
      published.push(name);
      // The release's temporary directory goes when it ends, so each tarball is kept for the test.
      tarballs[name] = path.join(kept, path.basename(tarball));
      writeFileSync(tarballs[name], readFileSync(tarball));
    },
    log: (line) => lines.push(line),
    changesetsOutput: options.changesetsOutput,
  });
  return { lines, published, tarballs };
}

/** The two npm majors the release reads, at the versions their answers below were recorded with. */
const NPM_11: Npm = npmOfVersion("11.19.1\n");
const NPM_12: Npm = npmOfVersion("12.2.3\n");

/**
 * `npm view <name>@<version> version --json` as each major answers it, recorded: npm 11.19.1 answers the version as a
 * string, npm 12.2.3 as an array of one string, and both answer a missing package and a missing version alike, with an
 * E404 error object and exit 1.
 */
const VIEW_PUBLISHED = { "11": '"7.0.0"\n', "12": '[\n  "7.0.0"\n]\n' } as const;
const VIEW_MISSING_PACKAGE = `${JSON.stringify(
  {
    error: {
      code: "E404",
      summary: "Not Found - GET https://registry.npmjs.org/no-such-pkg-zz9q8x7 - Not found",
      detail:
        "The requested resource 'no-such-pkg-zz9q8x7@1.0.0' could not be found or you do not have permission to access it.\n\nNote that you can also install from a\ntarball, folder, http url, or git url.",
    },
  },
  null,
  2,
)}\n`;
const VIEW_MISSING_VERSION = `${JSON.stringify(
  {
    error: {
      code: "E404",
      summary: "No match found for version 0.0.999",
      detail:
        "The requested resource 'typescript@0.0.999' could not be found or you do not have permission to access it.\n\nNote that you can also install from a\ntarball, folder, http url, or git url.",
    },
  },
  null,
  2,
)}\n`;

describe("the npm version", () => {
  test("npm 11 and npm 12 are read, by their major", () => {
    expect(NPM_11).toEqual({ version: "11.19.1", major: 11 });
    expect(NPM_12).toEqual({ version: "12.2.3", major: 12 });
  });

  test("any other major, or an answer that is no version, is refused by name", () => {
    expect(() => npmOfVersion("10.9.2\n")).toThrow(
      "npm 10.9.2 is not a version the release reads; it reads the answers of npm 11 and npm 12",
    );
    expect(() => npmOfVersion("13.0.0\n")).toThrow(
      "npm 13.0.0 is not a version the release reads; it reads the answers of npm 11 and npm 12",
    );
    expect(() => npmOfVersion("")).toThrow('npm --version answered ""');
    expect(() => npmOfVersion("eleven\n")).toThrow('npm --version answered "eleven"');
  });
});

describe("the registry's answer", () => {
  for (const npm of [NPM_11, NPM_12]) {
    const major = String(npm.major) as "11" | "12";

    test(`npm ${major}: a version the registry holds is published, and an E404 for the package or the version is not`, () => {
      expect(
        registryAnswer(npm, "is-number", "7.0.0", { exitCode: 0, stdout: VIEW_PUBLISHED[major], stderr: "" }),
      ).toBe(true);
      for (const stdout of [VIEW_MISSING_PACKAGE, VIEW_MISSING_VERSION]) {
        expect(registryAnswer(npm, "a", "0.1.0", { exitCode: 1, stdout, stderr: "npm error code E404" })).toBe(false);
      }
    });

    test(`npm ${major}: a failure other than E404 is refused, naming the package and npm's error`, () => {
      const failed = JSON.stringify({ error: { code: "E401", summary: "Unauthorized" } });
      expect(() =>
        registryAnswer(npm, "a", "0.1.0", { exitCode: 1, stdout: failed, stderr: "npm error code E401" }),
      ).toThrow("npm view a@0.1.0 failed (exit 1): npm error code E401");
      expect(() =>
        registryAnswer(npm, "a", "0.1.0", { exitCode: 1, stdout: "", stderr: "npm error code E401" }),
      ).toThrow("npm view a@0.1.0 failed (exit 1): npm error code E401");
    });
  }

  test("an answer that is not its major's shape for the version is refused, naming the npm version and the answer", () => {
    const cases: [Npm, string][] = [
      [NPM_11, ""],
      [NPM_11, "not json"],
      [NPM_11, '"0.2.0"'],
      [NPM_11, VIEW_PUBLISHED["12"]],
      [NPM_12, '"7.0.0"'],
      [NPM_12, '["0.2.0"]'],
      [NPM_12, '["7.0.0", "7.0.0"]'],
      [NPM_12, "[]"],
    ];
    for (const [npm, stdout] of cases) {
      expect(() => registryAnswer(npm, "is-number", "7.0.0", { exitCode: 0, stdout, stderr: "" })).toThrow(
        `npm ${npm.version} answered npm view is-number@7.0.0 with ${JSON.stringify(stdout.trim())}`,
      );
    }
  });
});

const INTEGRITY = "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==";

/**
 * `npm view is-number@7.0.0 dist.integrity --json` and `npm view is-number dist-tags.latest --json` as each major
 * answers them, recorded with npm 11.21.3 and npm 12.2.3: npm 11 answers the value, npm 12 an array of it.
 */
const VIEW_FIELD = {
  "11": (value: string) => `${JSON.stringify(value)}\n`,
  "12": (value: string) => `${JSON.stringify([value], null, 2)}\n`,
} as const;

describe("the registry's answer of one field", () => {
  for (const npm of [NPM_11, NPM_12]) {
    const major = String(npm.major) as "11" | "12";

    test(`npm ${major}: a version's integrity is read, and an E404 for it is refused`, () => {
      const answer = { exitCode: 0, stdout: VIEW_FIELD[major](INTEGRITY), stderr: "" };
      expect(integrityAnswer(npm, "is-number", "7.0.0", answer)).toBe(INTEGRITY);
      expect(() =>
        integrityAnswer(npm, "a", "0.1.0", {
          exitCode: 1,
          stdout: VIEW_MISSING_VERSION,
          stderr: "npm error code E404",
        }),
      ).toThrow("npm view a@0.1.0 dist.integrity answered E404 for a version the registry holds");
    });

    test(`npm ${major}: the latest catalog version is read; an unknown name or the placeholder is no catalog`, () => {
      const answer = (value: string) => ({ exitCode: 0, stdout: VIEW_FIELD[major](value), stderr: "" });
      expect(latestCatalogAnswer(npm, answer("1.14.0"))).toBe("1.14.0");
      expect(latestCatalogAnswer(npm, answer("0.0.0-stage"))).toBeNull();
      expect(
        latestCatalogAnswer(npm, { exitCode: 1, stdout: VIEW_MISSING_PACKAGE, stderr: "npm error code E404" }),
      ).toBeNull();
      for (const version of ["1.0.0", "2.1.0", "0.1.0"]) {
        expect(() => latestCatalogAnswer(npm, answer(version))).toThrow(
          `the registry's latest @libredb/provider-catalog is ${version}, neither the placeholder 0.0.0-stage nor a catalog version 1.<sequence>.0`,
        );
      }
    });
  }

  test("a failure other than E404, or an answer of neither major's shape, is refused by name", () => {
    expect(() =>
      integrityAnswer(NPM_11, "a", "0.1.0", { exitCode: 1, stdout: "", stderr: "npm error code E401" }),
    ).toThrow("npm view a@0.1.0 dist.integrity failed (exit 1): npm error code E401");
    for (const [npm, stdout] of [
      [NPM_11, VIEW_FIELD["12"](INTEGRITY)],
      [NPM_12, VIEW_FIELD["11"](INTEGRITY)],
      [NPM_12, "[]"],
      [NPM_11, "null"],
    ] as const) {
      expect(() => integrityAnswer(npm, "a", "0.1.0", { exitCode: 0, stdout, stderr: "" })).toThrow(
        `npm ${npm.version} answered npm view a@0.1.0 dist.integrity with ${JSON.stringify(stdout.trim())}`,
      );
    }
  });
});

/**
 * `npm view @libredb/provider-sdk versions --json` and `npm view '@libredb/studio@>=2.8.0' version dependencies --json`,
 * recorded with npm 11.21.3 and npm 12.2.3 and cut to what the release reads: both majors answer a list alike.
 */
const VIEW_SDK_VERSIONS = '[\n  "0.0.0-stage",\n  "0.1.0",\n  "0.22.2",\n  "0.23.0"\n]\n';
const studioAnswer = (...releases: [string, Record<string, string>?][]): string =>
  `${JSON.stringify(
    releases.map(([version, dependencies]) => ({ version, dependencies })),
    null,
    2,
  )}\n`;
const SDK = "@libredb/provider-sdk";

describe("the registry's answer of the SDK's versions and Studio's releases", () => {
  for (const npm of [NPM_11, NPM_12]) {
    test(`npm ${npm.major}: every version is read, and each Studio release with its exact SDK, in order`, () => {
      const answer = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
      expect(sdkVersionsAnswer(npm, answer(VIEW_SDK_VERSIONS))).toEqual(["0.0.0-stage", "0.1.0", "0.22.2", "0.23.0"]);
      const releases = studioAnswer(
        ["2.10.0", { pg: "^8.23.1", [SDK]: "0.23.0" }],
        ["2.8.0", { [SDK]: "0.11.0" }],
        ["2.9.0", { [SDK]: "0.21.0" }],
      );
      expect(studioReleasesAnswer(npm, answer(releases))).toEqual([
        { version: "2.8.0", sdk: "0.11.0" },
        { version: "2.9.0", sdk: "0.21.0" },
        { version: "2.10.0", sdk: "0.23.0" },
      ]);
    });
  }

  test("a failure, an E404 too, and an answer of another shape are refused by name", () => {
    const failed = { exitCode: 1, stdout: VIEW_MISSING_PACKAGE, stderr: "npm error code E404" };
    expect(() => sdkVersionsAnswer(NPM_12, failed)).toThrow(
      `npm view ${SDK} versions failed (exit 1): npm error code E404`,
    );
    expect(() => studioReleasesAnswer(NPM_12, failed)).toThrow(
      "npm view @libredb/studio@2.1.0 - 99999 version dependencies failed (exit 1): npm error code E404",
    );
    for (const stdout of ["", "[]", '"0.23.0"', "[1]", '["next"]']) {
      expect(() => sdkVersionsAnswer(NPM_11, { exitCode: 0, stdout, stderr: "" })).toThrow(
        `npm 11.19.1 answered npm view ${SDK} versions with ${JSON.stringify(stdout)}`,
      );
    }
    for (const stdout of ["", "[]", "{}", "[null]", '[{"dependencies":{}}]', '[{"version":"2.x"}]']) {
      expect(() => studioReleasesAnswer(NPM_11, { exitCode: 0, stdout, stderr: "" })).toThrow(
        `npm 11.19.1 answered npm view @libredb/studio@2.1.0 - 99999 version dependencies with ${JSON.stringify(stdout)}`,
      );
    }
  });

  test("a Studio release that names a range or no SDK is refused by its version", () => {
    const cases: [Record<string, string> | undefined, string][] = [
      [{ [SDK]: "^0.21.0" }, '"^0.21.0"'],
      [{ pg: "^8.23.1" }, "undefined"],
      [undefined, "undefined"],
    ];
    for (const [dependencies, stated] of cases) {
      const stdout = studioAnswer(["2.8.0", { [SDK]: "0.11.0" }], ["2.9.0", dependencies]);
      expect(() => studioReleasesAnswer(NPM_12, { exitCode: 0, stdout, stderr: "" })).toThrow(
        `@libredb/studio@2.9.0 states ${SDK} as ${stated}, not as an exact version`,
      );
    }
  });
});

/**
 * `npm pack <directory> --json` of one package as each major answers it, recorded with `--dry-run`, whose report has
 * the same members as the one a written pack answers: npm 11.19.1 answers an array of one report, npm 12.2.3 an object
 * keyed by the package's name.
 */
const PACK_REPORT = {
  id: "@scope/probe-a@0.1.0",
  name: "@scope/probe-a",
  version: "0.1.0",
  size: 188,
  unpackedSize: 62,
  shasum: "b8b335ba9c1e9d77c14bb2ed7704ab1a3b43c998",
  integrity: "sha512-n/8uLRUURdQ4xxPHaNYbV8DtTC84hkexn3McgPjoBivISK5+eWYANgKZC15Xn8/NLhKSqbZzyK26E9PeHCXVAA==",
  filename: "scope-probe-a-0.1.0.tgz",
  files: [
    { path: "index.js", size: 2, mode: 420 },
    { path: "package.json", size: 60, mode: 420 },
  ],
  entryCount: 2,
  bundled: [],
};
const PACK_ANSWER = {
  "11": `${JSON.stringify([PACK_REPORT], null, 2)}\n`,
  "12": `${JSON.stringify({ "@scope/probe-a": PACK_REPORT }, null, 2)}\n`,
} as const;

describe("the pack report", () => {
  for (const npm of [NPM_11, NPM_12]) {
    const major = String(npm.major) as "11" | "12";

    test(`npm ${major}: the report of the one package is read, its files and sizes`, () => {
      const report = packReportAnswer(npm, "/staged", "@scope/probe-a", PACK_ANSWER[major]);

      expect(report.size).toBe(188);
      expect(report.unpackedSize).toBe(62);
      expect(report.files.map((file) => [file.path, file.size])).toEqual([
        ["index.js", 2],
        ["package.json", 60],
      ]);
    });
  }

  test("an answer that is not its major's shape of the one package's report is refused, naming the npm version, the failed check and the answer", () => {
    const other = { ...PACK_REPORT, name: "other", id: "other@0.1.0" };
    const shape11 = "the shape check (npm 11 answers an array of one report)";
    const shape12 = "the shape check (npm 12 answers an object of one report, keyed by the package's name)";
    const name = "the name check (the report is not of @scope/probe-a)";
    const size = "the size check (size and unpackedSize are not both numbers)";
    const files = "the files check (files is not a list of paths with their sizes)";
    const tarball = "the tarball check (integrity is not a string, or filename is not a file name)";
    const cases: [Npm, string, string][] = [
      [NPM_11, "", shape11],
      [NPM_11, "not json", shape11],
      [NPM_11, PACK_ANSWER["12"], shape11],
      [NPM_11, "[]", shape11],
      [NPM_11, JSON.stringify([PACK_REPORT, PACK_REPORT]), shape11],
      [NPM_11, JSON.stringify([null]), shape11],
      [NPM_11, JSON.stringify([other]), name],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, size: "188" }]), size],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, unpackedSize: null }]), size],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, files: {} }]), files],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, files: [{ path: "index.js" }] }]), files],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, files: [null] }]), files],
      [NPM_12, PACK_ANSWER["11"], shape12],
      [NPM_12, "{}", shape12],
      [NPM_12, "null", shape12],
      [NPM_12, JSON.stringify({ "@scope/probe-a": PACK_REPORT, other }), shape12],
      [NPM_12, JSON.stringify({ "@scope/probe-a": [PACK_REPORT] }), shape12],
      [NPM_12, JSON.stringify({ other: PACK_REPORT }), name],
      [NPM_12, JSON.stringify({ "@scope/probe-a": other }), name],
      [NPM_12, JSON.stringify({ "@scope/probe-a": { ...PACK_REPORT, size: null } }), size],
      [NPM_12, JSON.stringify({ "@scope/probe-a": { ...PACK_REPORT, files: [{ size: 2 }] } }), files],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, integrity: null }]), tarball],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, filename: undefined }]), tarball],
      [NPM_11, JSON.stringify([{ ...PACK_REPORT, filename: "" }]), tarball],
      [NPM_12, JSON.stringify({ "@scope/probe-a": { ...PACK_REPORT, filename: "../x.tgz" } }), tarball],
      [NPM_12, JSON.stringify({ "@scope/probe-a": { ...PACK_REPORT, filename: "a\\x.tgz" } }), tarball],
    ];
    for (const [npm, stdout, check] of cases) {
      expect(() => packReportAnswer(npm, "/staged", "@scope/probe-a", stdout)).toThrow(
        `npm ${npm.version} answered npm pack of /staged with an answer that fails ${check}: ${JSON.stringify(stdout.trim())}`,
      );
    }
  });
});

describe("a refused answer", () => {
  test("a long answer is cut to its first 2000 characters in the refusal, which still names the failed check past the cut", () => {
    const long = JSON.stringify([{ ...PACK_REPORT, padding: "x".repeat(3000), files: null }]);
    const view = `"${"9".repeat(3000)}"`;

    expect(() => packReportAnswer(NPM_11, "/staged", "@scope/probe-a", long)).toThrow(
      `npm 11.19.1 answered npm pack of /staged with an answer that fails the files check (files is not a list of paths with their sizes): ${JSON.stringify(long.slice(0, 2000))} (the first 2000 of ${long.length} characters)`,
    );
    expect(() => registryAnswer(NPM_11, "a", "0.1.0", { exitCode: 0, stdout: view, stderr: "" })).toThrow(
      `npm 11.19.1 answered npm view a@0.1.0 with ${JSON.stringify(view.slice(0, 2000))} (the first 2000 of ${view.length} characters)`,
    );
  });
});

const ALPHA = "@libredb/provider-alpha";
const BETA = "@libredb/provider-beta";
const CATALOG = "@libredb/provider-catalog";

/** A row of a planted provider at 0.1.0, of integrity `fill` (see `plantedIntegrity`). */
function plantedRow(engine: string, fill: number, withdrawn: CatalogRow["withdrawn"] = null): CatalogRow {
  return {
    integrity: plantedIntegrity(fill),
    contract: "0.1",
    engines: [engine],
    native: false,
    stateDirectory: false,
    unpackedSize: 100,
    withdrawn,
    review: null,
  };
}

/** A valid integrity of 64 bytes of `fill`, for a row whose tarball the test never packs. */
function plantedIntegrity(fill: number): string {
  return `sha512-${Buffer.alloc(64, fill).toString("base64")}`;
}

describe("the release", () => {
  test("a dry run builds, packs and guards every package the registry does not hold and the catalog, prints each file list and size, and publishes nothing", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: true } });

    const { lines, published } = await run(root, { dryRun: true });

    expect(published).toEqual([]);
    expect(lines.filter((line) => line.startsWith("New tag:"))).toEqual([]);
    expect(lines).toContain("dry run: @libredb/provider-alpha@0.1.0 would be published");
    expect(lines).toContain("dry run: @libredb/provider-beta@0.1.0 would be published");
    expect(lines.at(-1)).toBe("dry run: @libredb/provider-catalog@1.1.0 would be published, last");
    const beta = lines.find((line) => line.startsWith("@libredb/provider-beta@0.1.0: "));
    expect(beta).toMatch(/^@libredb\/provider-beta@0\.1\.0: 6 files, \d+ bytes packed, \d+ bytes unpacked$/);
    const betaFiles = lines.slice(lines.indexOf(beta as string) + 1, lines.indexOf(beta as string) + 7);
    expect(betaFiles.map((line) => line.trim().split(" ")[0])).toEqual([
      "LICENSE",
      "THIRD_PARTY_NOTICES.txt",
      "dist/index.mjs",
      "dist/secrets.txt",
      "libredb-provider.json",
      "package.json",
    ]);
    const catalog = lines.find((line) => line.startsWith("@libredb/provider-catalog@1.1.0: "));
    expect(catalog).toMatch(/: 10 files, /);
    expect(lines).toContain("catalog: @libredb/provider-catalog@1.1.0, sequence 1, 2 rows, 2 added");
  });

  test("a dry run with all prepares, packs and guards every package, the registry's versions too, and publishes nothing", async () => {
    const root = plantRepository(
      { alpha: { native: false }, beta: { native: true } },
      {
        seed: {
          sequence: 1,
          packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1) }, [BETA]: { "0.1.0": plantedRow("beta", 2) } },
        },
      },
    );
    const lines: string[] = [];
    const published: string[] = [];

    await release({
      root,
      ...STAND_INS,
      dryRun: true,
      all: true,
      registry: registry([`${ALPHA}@0.1.0`, `${BETA}@0.1.0`]),
      publish: (tarball) => {
        published.push(tarball);
      },
      log: (line) => lines.push(line),
    });

    expect(published).toEqual([]);
    expect(lines.filter((line) => line.startsWith("skip "))).toEqual([]);
    expect(lines.find((line) => line.startsWith("@libredb/provider-alpha@0.1.0: "))).toMatch(/: 6 files, /);
    expect(lines.find((line) => line.startsWith("@libredb/provider-beta@0.1.0: "))).toMatch(/: 6 files, /);
    expect(lines).toContain("dry run: @libredb/provider-alpha@0.1.0 is on the registry, so it would not be published");
    expect(lines).toContain("dry run: @libredb/provider-beta@0.1.0 is on the registry, so it would not be published");
    expect(lines).toContain("catalog: @libredb/provider-catalog@1.1.0, sequence 1, 2 rows, 0 added");
  });

  test("a dry run with all refuses a package the registry holds whose published directory cannot be written", async () => {
    const root = plantRepository({ alpha: { native: false, fail: true } });

    await expect(
      release({
        root,
        ...STAND_INS,
        dryRun: true,
        all: true,
        registry: registry([`${ALPHA}@0.1.0`]),
        publish: () => {},
        log: () => {},
      }),
    ).rejects.toThrow("the build of providers/alpha failed (exit 3)");
  });

  test("all is refused without the dry run", async () => {
    const root = plantRepository({ alpha: { native: false } });

    await expect(
      release({
        root,
        ...STAND_INS,
        dryRun: false,
        all: true,
        registry: registry([]),
        publish: () => {},
        log: () => {},
      }),
    ).rejects.toThrow("all is only a dry run's option");
  });

  test("a package the registry already holds at its version is skipped, by name", async () => {
    const alpha = earlierTarball("alpha");
    const alphaRow = { ...plantedRow("alpha", 1), integrity: integrityOf(alpha) };
    const root = plantRepository(
      { alpha: { native: false }, beta: { native: false } },
      { seed: { sequence: 1, packages: { [ALPHA]: { "0.1.0": alphaRow } } } },
    );

    const { lines, published } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: { tarballs: { [`${ALPHA}@0.1.0`]: alpha } },
    });

    expect(lines).toContain("skip @libredb/provider-alpha@0.1.0: the registry holds it");
    expect(published).toEqual([BETA, CATALOG]);
  });

  test("a publish prints New tag for each package and writes the git-tag event the changesets action reads; the catalog gets neither", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: true } });
    const changesetsOutput = path.join(temporary(), "changesets.ndjson");

    const { lines, published } = await run(root, { dryRun: false, changesetsOutput });

    expect(published).toEqual([ALPHA, BETA, CATALOG]);
    expect(lines.filter((line) => line.startsWith("New tag:"))).toEqual([
      "New tag: @libredb/provider-alpha@0.1.0",
      "New tag: @libredb/provider-beta@0.1.0",
    ]);
    expect(lines.at(-1)).toBe("Published the catalog: @libredb/provider-catalog@1.1.0");
    expect(
      readFileSync(changesetsOutput, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { type: "git-tag", tag: "@libredb/provider-alpha@0.1.0", packageName: ALPHA },
      { type: "git-tag", tag: "@libredb/provider-beta@0.1.0", packageName: BETA },
    ]);
  });

  test("a failing build stops the release before any package is published, naming the package", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false, fail: true } });
    const published: string[] = [];

    await expect(
      release({
        root,
        ...STAND_INS,
        dryRun: false,
        registry: registry([]),
        publish: (tarball) => {
          published.push(tarball);
        },
        log: () => {},
      }),
    ).rejects.toThrow("the build of providers/beta failed (exit 3)");
    expect(published).toEqual([]);
  });

  test("a failing publish names the package, its version and its tarball, and publishes no catalog", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    const published: string[] = [];
    let betaTarball = "";

    const failure = release({
      root,
      ...STAND_INS,
      dryRun: false,
      registry: registry([]),
      publish: (tarball) => {
        if (tarball.includes("providers__beta")) {
          betaTarball = tarball;
          throw new Error("npm publish failed (exit 1)");
        }
        published.push(packedName(tarball));
      },
      log: () => {},
    });

    const refusal = await failure.then(
      () => null,
      (error: unknown) => error,
    );
    // The tarball is the platform's own path, so the sentence is matched against the one publish was given.
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(
      `the publish of @libredb/provider-beta@0.1.0 from ${betaTarball} failed: npm publish failed (exit 1)`,
    );
    expect(path.isAbsolute(betaTarball)).toBe(true);
    expect(path.basename(betaTarball)).toBe("libredb-provider-beta-0.1.0.tgz");
    expect(path.basename(path.dirname(betaTarball))).toBe("providers__beta");
    expect(published).toEqual([ALPHA]);
  });

  test("nothing to publish is said in one line", async () => {
    const root = plantRepository({ alpha: { native: false } });

    const { lines, published } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: { latestCatalog: { sequence: 2, packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1) } } } },
    });

    expect(published).toEqual([]);
    expect(lines.slice(-2)).toEqual([
      "catalog: @libredb/provider-catalog@1.2.0 states every row, withdrawal and need; no new catalog",
      "release: every package's version is on the registry; nothing to publish",
    ]);
  });
});

describe("the catalog", () => {
  test("is published last, with a row for each provider version the run publishes, its integrity that of the tarball published", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: true } });

    const { published, tarballs } = await run(root, { dryRun: false });

    expect(published).toEqual([ALPHA, BETA, CATALOG]);
    const catalogTarball = tarballs[CATALOG] as string;
    expect(JSON.parse(packedFile(catalogTarball, "package.json"))).toMatchObject({
      name: CATALOG,
      version: "1.1.0",
      files: ["catalog.json", "needs.json", "catalog.sigstore.json", "products.json", "logos", "logo-sources.json"],
    });
    const catalog = readCatalog(packedFile(catalogTarball, "catalog.json"), "the published catalog");
    expect(catalog.sequence).toBe(1);
    expect(Object.keys(catalog.packages)).toEqual([ALPHA, BETA]);
    const alpha = catalog.packages[ALPHA]?.["0.1.0"];
    const beta = catalog.packages[BETA]?.["0.1.0"];
    expect(alpha).toMatchObject({
      integrity: integrityOf(tarballs[ALPHA] as string),
      engines: ["alpha"],
      native: false,
    });
    expect(beta).toMatchObject({ integrity: integrityOf(tarballs[BETA] as string), engines: ["beta"], native: true });
    expect(alpha?.unpackedSize).toBeGreaterThan(0);
  });

  test("after a published catalog, the next is one sequence higher and keeps every row it holds", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const gamma = { "@libredb/provider-gamma": { "1.0.0": plantedRow("gamma", 9) } };

    const { published, tarballs } = await run(root, {
      dryRun: false,
      holdings: { latestCatalog: { sequence: 3, packages: gamma } },
    });

    expect(published).toEqual([ALPHA, CATALOG]);
    const catalog = readCatalog(packedFile(tarballs[CATALOG] as string, "catalog.json"), "the published catalog");
    expect(catalog.sequence).toBe(4);
    expect(Object.keys(catalog.packages)).toEqual([ALPHA, "@libredb/provider-gamma"]);
    expect(JSON.parse(packedFile(tarballs[CATALOG] as string, "package.json")).version).toBe("1.4.0");
  });

  test("a catalog that cannot be built publishes nothing, no provider either", async () => {
    const withdrawals = { [BETA]: { "0.1.0": { reason: "x", advisory: "none" } } };
    const cases: [string, PlantedCatalog, readonly string[], string][] = [
      [
        "an unknown withdrawal",
        { withdrawals },
        [],
        "catalog/withdrawals.json withdraws @libredb/provider-beta@0.1.0, which no catalog row names",
      ],
      [
        "a catalog version the registry holds",
        {},
        [`${CATALOG}@1.1.0`],
        "@libredb/provider-catalog@1.1.0 is on the registry, and it is not the registry's latest catalog",
      ],
      [
        "an engine without its category",
        { productFacts: "{}\n" },
        [],
        'catalog/product-facts.json: @libredb/provider-alpha has no "ALPHA": add the line "ALPHA": { "category": "<category>" }',
      ],
    ];
    for (const [, catalog, registryHolds, message] of cases) {
      const root = plantRepository({ alpha: { native: false } }, catalog);
      const published: string[] = [];
      await expect(
        release({
          root,
          ...STAND_INS,
          dryRun: false,
          registry: registry(registryHolds),
          publish: (tarball) => {
            published.push(tarball);
          },
          log: () => {},
        }),
      ).rejects.toThrow(message);
      expect(published).toEqual([]);
    }
  });

  test("a latest catalog whose sequence is not its version's is refused", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const text = catalogText({ sequence: 2, packages: {} });

    await expect(
      release({
        root,
        ...STAND_INS,
        dryRun: true,
        registry: () => ({ ...registry([])(), latestCatalog: () => ({ version: "1.3.0", text, needs: NO_NEEDS }) }),
        publish: () => {},
        log: () => {},
      }),
    ).rejects.toThrow("@libredb/provider-catalog@1.3.0 holds the sequence 2, not its version's");
  });

  test("a provider version the registry holds and no catalog row names gets its row when its rebuilt tarball's integrity is the registry's, and is refused otherwise", async () => {
    // A run publishes alpha, and its catalog's publish fails: the registry holds alpha, and no catalog.
    const root = plantRepository({ alpha: { native: false } });
    let alphaIntegrity = "";
    let alphaTarball: Uint8Array = new Uint8Array();
    await expect(
      release({
        root,
        ...STAND_INS,
        dryRun: false,
        registry: registry([]),
        publish: (tarball) => {
          if (packedName(tarball) === CATALOG) throw new Error("npm publish failed (exit 1)");
          alphaIntegrity = integrityOf(tarball);
          alphaTarball = readFileSync(tarball);
        },
        log: () => {},
      }),
    ).rejects.toThrow("the publish of @libredb/provider-catalog@1.1.0 from ");
    expect(alphaIntegrity).toStartWith("sha512-");

    const recovered = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: {
        integrities: { [`${ALPHA}@0.1.0`]: alphaIntegrity },
        tarballs: { [`${ALPHA}@0.1.0`]: alphaTarball },
      },
    });

    expect(recovered.published).toEqual([CATALOG]);
    expect(recovered.lines).toContain(
      "catalog: @libredb/provider-alpha@0.1.0 is on the registry and in no catalog row; its rebuilt tarball's integrity is the registry's, so its row is added",
    );
    const catalog = readCatalog(packedFile(recovered.tarballs[CATALOG] as string, "catalog.json"), "the catalog");
    expect(catalog.packages[ALPHA]?.["0.1.0"]?.integrity).toBe(alphaIntegrity);
    expect(publishedProducts(recovered.tarballs).map((row) => [row.id, row.version])).toEqual([["alpha", "0.1.0"]]);

    const other = plantedIntegrity(5);
    const published: string[] = [];
    await expect(
      release({
        root,
        ...STAND_INS,
        dryRun: false,
        registry: registry([`${ALPHA}@0.1.0`], { integrities: { [`${ALPHA}@0.1.0`]: other } }),
        publish: (tarball) => {
          published.push(tarball);
        },
        log: () => {},
      }),
    ).rejects.toThrow(
      `@libredb/provider-alpha@0.1.0 is on the registry and in no catalog row, and its rebuilt tarball's integrity ${alphaIntegrity} is not the registry's ${other}: the release cannot state its row, so release a new version of the package`,
    );
    expect(published).toEqual([]);
  });

  test("a withdrawal alone publishes the next catalog and no provider", async () => {
    const withdrawal = { reason: "published from a broken build", advisory: "GHSA-aaaa-bbbb-cccc" };
    const root = plantRepository({ alpha: { native: false } }, { withdrawals: { [ALPHA]: { "0.1.0": withdrawal } } });

    const { published, tarballs } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: { latestCatalog: { sequence: 2, packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1) } } } },
    });

    expect(published).toEqual([CATALOG]);
    const catalog = readCatalog(packedFile(tarballs[CATALOG] as string, "catalog.json"), "the catalog");
    expect(catalog).toEqual({ sequence: 3, packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1, withdrawal) } } });
  });

  test("a dry run with all packs the catalog too when it does not change, and would not publish it", async () => {
    const latestCatalog = { sequence: 7, packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1) } } };
    const dryRun = async (root: string): Promise<string[]> => {
      const lines: string[] = [];
      await release({
        root,
        ...STAND_INS,
        dryRun: true,
        all: true,
        registry: registry([`${ALPHA}@0.1.0`, `${CATALOG}@1.7.0`], { latestCatalog }),
        publish: () => {},
        log: (line) => lines.push(line),
      });
      return lines;
    };

    const lines = await dryRun(plantRepository({ alpha: { native: false } }));

    expect(lines.find((line) => line.startsWith(`${CATALOG}@1.7.0: `))).toMatch(/: 9 files, /);
    expect(lines.slice(-2)).toEqual([
      `catalog: ${CATALOG}@1.7.0 states every row, withdrawal and need; no new catalog`,
      `dry run: ${ALPHA}@0.1.0 is on the registry, so it would not be published`,
    ]);
    await expect(dryRun(plantRepository({ alpha: { native: false } }, { productFacts: "{}\n" }))).rejects.toThrow(
      `${ALPHA} has no "ALPHA"`,
    );
  });

  /** What the planted provider `name` needs, by a stand-in that asks for `sdk`. */
  const asking =
    (sdk: string) =>
    ({ added }: NeedsInput): WorkedOutNeeds => ({
      needs: added.map(({ name, version }) => ({ name, version, sdk, reason: "a planted reason" })),
      members: [
        { member: "Session.sender", sdk, packages: 1 },
        { member: "Session.state=waiting", sdk, packages: 0 },
      ],
      releasedSdk: "0.23.0",
    });

  /** The needs of the catalog a run published. */
  const publishedNeeds = (tarballs: Record<string, string>) =>
    readNeeds(packedFile(tarballs[CATALOG] as string, "needs.json"), "the published needs");

  test("states what each version it adds needs, keeps the needs of earlier ones, and the release says why", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const gamma = { "1.0.0": { sdk: "0.25.0" } };
    const { lines, tarballs } = await run(root, {
      dryRun: false,
      workOutNeeds: asking("0.24.0"),
      holdings: {
        latestCatalog: { sequence: 3, packages: { "@libredb/provider-gamma": { "1.0.0": plantedRow("gamma", 9) } } },
        needs: needsText({ studio: STUDIO_RELEASES, packages: { "@libredb/provider-gamma": gamma } }),
      },
    });

    expect(publishedNeeds(tarballs)).toEqual({
      studio: STUDIO_RELEASES,
      packages: { [ALPHA]: { "0.1.0": { sdk: "0.24.0" } }, "@libredb/provider-gamma": gamma },
    });
    expect(lines.filter((line) => line.startsWith("needs: "))).toEqual([
      `needs: ${ALPHA}@0.1.0 needs the SDK 0.24.0: a planted reason`,
      "needs: Session.sender, new in the SDK 0.24.0, holds back 1 of 1 packages",
      "needs: Session.state=waiting, new in the SDK 0.24.0, holds back 0 of 1 packages",
      "needs: npm holds the SDK 0.23.0 already, so a member this commit adds to it is judged once the SDK has its next version",
    ]);
  });

  test("holds the needs against the SDK the run publishes, by its version and its tarball", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const sdk = JSON.stringify({ name: SDK, version: "0.24.0" });
    write(path.join(root, "sdk/package.json"), sdk);
    const owns: NeedsInput["own"][] = [];
    const tarballs: Record<string, Uint8Array> = {};
    const lines: string[] = [];
    await release({
      root,
      ...STAND_INS,
      workOutNeeds: (input) => {
        owns.push(input.own);
        return STAND_INS.workOutNeeds();
      },
      stageSdk: async (directory) => write(path.join(directory, "package.json"), sdk),
      dryRun: false,
      registry: registry([]),
      publish: (tarball) => {
        tarballs[packedName(tarball)] = readFileSync(tarball);
      },
      log: (line) => lines.push(line),
    });
    expect(owns).toEqual([{ version: "0.24.0", tarball: tarballs[SDK] as Uint8Array }]);
    expect(lines.filter((line) => line.includes("npm holds the SDK"))).toEqual([]);
  });

  test("a version an earlier run published without its catalog gets its need too", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const first = await run(root, { dryRun: false });
    const alpha = first.tarballs[ALPHA] as string;

    const { published, tarballs } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      workOutNeeds: asking("0.24.0"),
      holdings: {
        integrities: { [`${ALPHA}@0.1.0`]: integrityOf(alpha) },
        tarballs: { [`${ALPHA}@0.1.0`]: readFileSync(alpha) },
      },
    });

    expect(published).toEqual([CATALOG]);
    expect(publishedNeeds(tarballs).packages).toEqual({ [ALPHA]: { "0.1.0": { sdk: "0.24.0" } } });
  });

  test("a Studio release alone publishes the next catalog and no provider, as does a catalog from before needs.json", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const latestCatalog = { sequence: 2, packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1) } } };
    const tarballs = { [`${ALPHA}@0.1.0`]: earlierTarball("alpha") };
    latestCatalog.packages[ALPHA]["0.1.0"] = {
      ...plantedRow("alpha", 1),
      integrity: integrityOf(tarballs[`${ALPHA}@0.1.0`] as Uint8Array),
    };
    const studioReleases = [...STUDIO_RELEASES, { version: "2.10.0", sdk: "0.23.0" }];
    for (const holdings of [
      { latestCatalog, tarballs, studioReleases },
      { latestCatalog, tarballs, studioReleases, needs: null },
    ]) {
      const next = await run(root, { dryRun: false, published: [`${ALPHA}@0.1.0`], holdings });
      expect(next.published).toEqual([CATALOG]);
      expect(publishedNeeds(next.tarballs)).toEqual({ studio: studioReleases, packages: {} });
      const catalog = readCatalog(packedFile(next.tarballs[CATALOG] as string, "catalog.json"), "the catalog");
      expect(catalog).toEqual({ ...latestCatalog, sequence: 3 });
    }
  });

  test("is signed over every other file it holds, before anything is published", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const statements: string[] = [];
    const { tarballs } = await run(root, {
      dryRun: false,
      sign: (statement) => {
        statements.push(statement);
        return SIGNATURE;
      },
    });

    const tarball = tarballs[CATALOG] as string;
    const files = [...filesInTarball(readFileSync(tarball)).keys()].sort();
    expect(files).toEqual([
      "LICENSE",
      "README.md",
      "catalog.json",
      "catalog.sigstore.json",
      "logo-sources.json",
      "logos/alpha.svg",
      "needs.json",
      "package.json",
      "products.json",
    ]);
    expect(packedFile(tarball, "catalog.sigstore.json")).toBe(SIGNATURE);
    expect(statements).toHaveLength(1);
    const { subject, predicate } = JSON.parse(statements[0] as string);
    expect(subject.map(({ name }: { name: string }) => name)).toEqual(
      files.filter((file) => file !== "catalog.sigstore.json"),
    );
    expect(predicate).toEqual({ package: CATALOG, version: "1.1.0", sequence: 1 });
  });

  test("a file changed after the statement was made is refused, and nothing is published", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const published: string[] = [];
    let staged = "";
    const refused = release({
      root,
      ...STAND_INS,
      sign: () => {
        write(path.join(staged, "README.md"), "# another\n");
        return SIGNATURE;
      },
      dryRun: false,
      registry: (_, temp) => {
        staged = path.join(temp, "catalog/package");
        return registry([])();
      },
      publish: (tarball) => published.push(tarball),
      log: () => {},
    });
    await expect(refused).rejects.toThrow(
      "the catalog's tarball is not as signed: README.md is not the file the statement names",
    );
    expect(published).toEqual([]);
  });

  test("whose needs cannot be worked out or that cannot be signed publishes nothing, and the next run starts again", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const refuse = (message: string) => () => {
      throw new Error(message);
    };
    for (const broken of [{ sign: refuse("no identity") }, { workOutNeeds: refuse("no SDK admits it") }]) {
      const published: string[] = [];
      const failed = release({
        root,
        ...STAND_INS,
        ...broken,
        dryRun: false,
        registry: registry([]),
        publish: (tarball) => published.push(tarball),
        log: () => {},
      });
      await expect(failed).rejects.toThrow(
        /^(no identity|no SDK admits it): nothing was published, and the release can be run again$/,
      );
      expect(published).toEqual([]);
    }
    expect((await run(root, { dryRun: false })).published).toEqual([ALPHA, CATALOG]);
  });

  test("whose publish fails is built at the same sequence by the next run, and signed again", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const sequences: number[] = [];
    const sign = (statement: string): string => {
      sequences.push(JSON.parse(statement).predicate.sequence);
      return SIGNATURE;
    };
    let alpha = new Uint8Array();
    const failed = release({
      root,
      ...STAND_INS,
      sign,
      dryRun: false,
      registry: registry([]),
      publish: (tarball) => {
        if (packedName(tarball) === CATALOG) throw new Error("npm publish failed (exit 1)");
        alpha = readFileSync(tarball);
      },
      log: () => {},
    });
    await expect(failed).rejects.toThrow("npm publish failed (exit 1)");

    const { published } = await run(root, {
      dryRun: false,
      sign,
      published: [`${ALPHA}@0.1.0`],
      holdings: {
        integrities: { [`${ALPHA}@0.1.0`]: integrityOf(alpha) },
        tarballs: { [`${ALPHA}@0.1.0`]: alpha },
      },
    });
    expect(published).toEqual([CATALOG]);
    expect(sequences).toEqual([1, 1]);
  });

  test("a dry run signs nothing and says so; with all it works out every package's need and adds none", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const sign = (): string => {
      throw new Error("a dry run has nothing to sign with");
    };
    expect((await run(root, { dryRun: true, sign })).lines).toContain(
      `dry run: ${CATALOG}@1.1.0 is not signed; its statement names 8 files`,
    );

    const lines: string[] = [];
    await release({
      root,
      sign,
      workOutNeeds: asking("0.24.0"),
      dryRun: true,
      all: true,
      registry: registry([`${ALPHA}@0.1.0`], {
        latestCatalog: { sequence: 7, packages: { [ALPHA]: { "0.1.0": plantedRow("alpha", 1) } } },
      }),
      publish: () => {},
      log: (line) => lines.push(line),
    });
    expect(lines).toContain(`needs: ${ALPHA}@0.1.0 needs the SDK 0.24.0: a planted reason`);
    expect(lines).toContain(`catalog: ${CATALOG}@1.7.0 states every row, withdrawal and need; no new catalog`);
  });
});

describe("the manifest of a published package", () => {
  test("is the commit's, byte for byte, or nothing is published", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    const manifest = path.join(root, "providers/beta/libredb-provider.json");
    writeFileSync(manifest, `${readFileSync(manifest, "utf8")}\n`);

    const published: string[] = [];
    const options = {
      root,
      ...STAND_INS,
      dryRun: false,
      registry: registry([]),
      publish: (tarball: string) => {
        published.push(tarball);
      },
      log: () => {},
    };
    await expect(release(options)).rejects.toThrow(
      `the tarball of ${BETA}@0.1.0 holds another libredb-provider.json than the commit`,
    );
    expect(published).toEqual([]);

    rmSync(path.join(root, ".git"), { recursive: true });
    await expect(release(options)).rejects.toThrow("git show HEAD:./providers/alpha/libredb-provider.json failed");
  });
});

describe("the products", () => {
  /** A registry that holds alpha 0.1.0 as `tarball`, in its second catalog. */
  const earlierRelease = (tarball: Uint8Array): RegistryHoldings => ({
    tarballs: { [`${ALPHA}@0.1.0`]: tarball },
    latestCatalog: {
      sequence: 2,
      packages: { [ALPHA]: { "0.1.0": { ...plantedRow("alpha", 1), integrity: integrityOf(tarball) } } },
    },
  });

  const facts = (other: string): string =>
    factsText({ [ALPHA]: { ALPHA: { category: "SQL" }, [other]: { category: "Graph", id: "other" } } });

  test("a package the run publishes and one unchanged since an earlier release each have their rows, at their version", async () => {
    const alpha = earlierTarball("alpha");
    const root = plantRepository({ alpha: { native: false }, beta: { native: false, version: "0.2.0" } });

    const { published, tarballs, lines } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: {
        tarballs: { [`${ALPHA}@0.1.0`]: alpha },
        latestCatalog: {
          sequence: 2,
          packages: { [ALPHA]: { "0.1.0": { ...plantedRow("alpha", 1), integrity: integrityOf(alpha) } } },
        },
      },
    });

    expect(published).toEqual([BETA, CATALOG]);
    const logo = (id: string) => `https://cdn.jsdelivr.net/npm/${CATALOG}@1.3.0/logos/${id}.svg`;
    const rest = { kind: "engine", category: "SQL", location: "external", tested: ["1.0"] } as const;
    expect(publishedProducts(tarballs)).toEqual([
      { id: "alpha", name: "ALPHA", engine: "alpha", package: ALPHA, version: "0.1.0", ...rest, logo: logo("alpha") },
      { id: "beta", name: "BETA", engine: "beta", package: BETA, version: "0.2.0", ...rest, logo: logo("beta") },
    ]);
    expect(lines).toContain("products: 2 rows, 2 logos");
    const catalog = tarballs[CATALOG] as string;
    expect(JSON.parse(packedFile(catalog, "package.json")).version).toBe("1.3.0");
    for (const id of ["alpha", "beta"]) expect(packedFile(catalog, `logos/${id}.svg`)).toBe(LOGO);
  });

  test("a version the registry holds is listed by its published manifest where the repository's has changed since", async () => {
    const alpha = earlierTarball("alpha");
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    write(
      path.join(root, "providers", "alpha", "libredb-provider.json"),
      JSON.stringify({ contract: "0.1", runtime: {}, ...plantedProducts("alpha", ["Later"]) }),
    );
    write(
      path.join(root, "catalog", "product-facts.json"),
      facts("Later").replace(/\n\}\n$/, `,\n  "${BETA}": {\n    "BETA": { "category": "SQL" }\n  }\n}\n`),
    );
    const holdings = (tarball: Uint8Array): RegistryHoldings => ({
      tarballs: { [`${ALPHA}@0.1.0`]: tarball },
      latestCatalog: {
        sequence: 2,
        packages: { [ALPHA]: { "0.1.0": { ...plantedRow("alpha", 1), integrity: integrityOf(alpha) } } },
      },
    });

    const { tarballs } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: holdings(alpha),
    });

    expect(publishedProducts(tarballs).map(({ id }) => id)).toEqual(["alpha", "beta"]);

    const other = earlierTarball("alpha", ["Later"]);
    await expect(
      run(root, { dryRun: false, published: [`${ALPHA}@0.1.0`], holdings: holdings(other) }),
    ).rejects.toThrow(
      `the registry's tarball of ${ALPHA}@0.1.0 has the integrity ${integrityOf(other)}, and its catalog row ${integrityOf(alpha)}`,
    );
  });

  test("a product renamed or removed since its published version has no row, and another package is released", async () => {
    const alpha = earlierTarball("alpha", ["Former"]);
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });

    const { published, tarballs, lines } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: earlierRelease(alpha),
    });

    expect(published).toEqual([BETA, CATALOG]);
    expect(publishedProducts(tarballs).map(({ id }) => id)).toEqual(["alpha", "beta"]);
    expect(lines).toContain(
      `products: no row, since ${ALPHA}@0.1.0 names "Former", which the repository has renamed or removed since: release a new version of the package`,
    );
  });

  test("a compatible product that became an engine is one row with its id and its logo, in a package of its own", async () => {
    const alpha = earlierTarball("alpha", ["Other"]);
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    const directory = path.join(root, "catalog");
    write(
      path.join(directory, "product-facts.json"),
      factsText({ [ALPHA]: { ALPHA: { category: "SQL" } }, [BETA]: { BETA: { category: "Graph", id: "other-one" } } }),
    );
    renameSync(path.join(directory, "logos", "beta.svg"), path.join(directory, "logos", "other-one.svg"));
    write(path.join(directory, "logo-sources.json"), logoSourcesText({ alpha: "a page", "other-one": "a page" }));

    const { tarballs } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: earlierRelease(alpha),
    });

    expect(publishedProducts(tarballs).map(({ id, kind, engine, logo }) => ({ id, kind, engine, logo }))).toEqual([
      {
        id: "alpha",
        kind: "engine",
        engine: "alpha",
        logo: `https://cdn.jsdelivr.net/npm/${CATALOG}@1.3.0/logos/alpha.svg`,
      },
      {
        id: "other-one",
        kind: "engine",
        engine: "beta",
        logo: `https://cdn.jsdelivr.net/npm/${CATALOG}@1.3.0/logos/other-one.svg`,
      },
    ]);
  });

  test("a product that became an engine of the same package keeps its id while its published version names it compatible", async () => {
    const alpha = earlierTarball("alpha", ["GAMMA"]);
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    const directory = path.join(root, "catalog");
    const both = plantedProducts("alpha");
    const gamma = plantedProducts("gamma");
    write(
      path.join(root, "providers", "alpha", "libredb-provider.json"),
      JSON.stringify({
        engines: [...both.engines, ...gamma.engines],
        compatibility: [...both.compatibility, ...gamma.compatibility],
      }),
    );
    write(
      path.join(directory, "product-facts.json"),
      factsText({
        [ALPHA]: { ALPHA: { category: "SQL" }, GAMMA: { category: "Graph" } },
        [BETA]: { BETA: { category: "SQL" } },
      }),
    );
    write(path.join(directory, "logos", "gamma.svg"), LOGO);
    write(path.join(directory, "logo-sources.json"), logoSourcesText({ alpha: "a", beta: "a", gamma: "a" }));

    const { tarballs } = await run(root, {
      dryRun: false,
      published: [`${ALPHA}@0.1.0`],
      holdings: earlierRelease(alpha),
    });

    expect(publishedProducts(tarballs).map(({ id, kind, engine }) => [id, kind, engine])).toEqual([
      ["alpha", "engine", "alpha"],
      ["gamma", "compatible", "alpha"],
      ["beta", "engine", "beta"],
    ]);
  });

  test("a published tarball that cannot be fetched stops the release, which says that nothing was published", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    const { tarballs: _, ...holdings } = earlierRelease(earlierTarball("alpha"));
    await expect(run(root, { dryRun: false, published: [`${ALPHA}@0.1.0`], holdings })).rejects.toThrow(
      `the planted registry holds no tarball of ${ALPHA}@0.1.0: nothing was published, and the release can be run again`,
    );
  });

  test("a withdrawn version and one never released have no row, and the release says so", async () => {
    const root = plantRepository(
      { alpha: { native: false }, beta: { native: false, version: "0.0.0" }, gamma: { native: false } },
      { withdrawals: { [ALPHA]: { "0.1.0": { reason: "broken", advisory: "none" } } } },
    );

    const { tarballs, lines } = await run(root, { dryRun: false });

    expect(publishedProducts(tarballs).map(({ id }) => id)).toEqual(["gamma"]);
    expect(lines.filter((line) => line.startsWith("products: "))).toEqual([
      `products: no row, since ${ALPHA}@0.1.0 is withdrawn`,
      `products: no row, since ${BETA}@0.0.0 is at the version of a package before its first release`,
      "products: 1 rows, 3 logos",
    ]);
  });
});

describe("the credentials", () => {
  test("a package's build is not handed the npm token, the GitHub token or the OIDC request variables; the publish is", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const saved = Object.fromEntries(CREDENTIAL_NAMES.map((key) => [key, process.env[key]]));
    const planted = Object.fromEntries(CREDENTIAL_NAMES.map((key) => [key, `planted-${key}`]));
    Object.assign(process.env, planted);
    const seen: string[] = [];
    const given: unknown[] = [];
    try {
      await release({
        root,
        ...STAND_INS,
        dryRun: false,
        registry: registry([]),
        publish: (tarball, credentials) => {
          if (packedName(tarball) === ALPHA) seen.push(packedFile(tarball, "dist/secrets.txt"));
          given.push(credentials);
        },
        log: () => {},
      });
      expect(CREDENTIAL_NAMES.map((key) => process.env[key])).toEqual(CREDENTIAL_NAMES.map((key) => planted[key]));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(seen).toEqual([CREDENTIAL_NAMES.map((key) => `${key}=absent`).join("\n")]);
    expect(given).toEqual([planted, planted]);
  });
});

/**
 * The fake npm's own code, run by the Bun that runs this test. Each call appends its subcommand and, for each
 * credential, the value it sees or `absent` to the log its first argument names. It answers `npm --version` as npm 11,
 * `npm view` of the SDK's versions, of the one it lists and of Studio's releases with one each, of the latest catalog
 * with 1.7.0 where one is planted beside this script, and any other with an E404, so every provider is released, and
 * `npm pack <spec> --pack-destination <destination> --json` by writing a tarball into the destination and answering npm
 * 11's report of it: of every file under the directory `spec` but the one `PLANTED_LEFT_OUT` names, or of the planted
 * SDK or catalog beside this script where `spec` is none. `npm publish` succeeds without leaving the machine, and any
 * other call is refused.
 */
const FAKE_NPM = `import { createHash } from "node:crypto";
import { tarballOf, tarEntry } from ${JSON.stringify(path.join(import.meta.dir, "..", "helpers", "tarball"))};
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
const [log, command, ...rest] = process.argv.slice(2);
const names = ${JSON.stringify(CREDENTIAL_NAMES)};
appendFileSync(log, \`\${command} \${names.map((key) => \`\${key}=\${process.env[key] ?? "absent"}\`).join(" ")}\\n\`);
if (command === "--version") {
  console.log("11.19.1");
} else if (command === "view" && rest[1] === "versions") {
  console.log(JSON.stringify(["0.23.0"]));
} else if (command === "view" && rest[0].startsWith("@libredb/studio@")) {
  console.log(JSON.stringify([{ version: "2.9.0", dependencies: { "@libredb/provider-sdk": "0.21.0" } }]));
} else if (command === "view" && rest[0] === "@libredb/provider-sdk@0.23.0") {
  console.log(JSON.stringify("0.23.0"));
} else if (command === "view" && rest[1] === "dist-tags.latest" && existsSync(path.join(import.meta.dirname, "catalog"))) {
  console.log(JSON.stringify("1.7.0"));
} else if (command === "view") {
  console.log(JSON.stringify({ error: { code: "E404" } }));
  process.exit(1);
} else if (command === "pack") {
  const [, planted] = /^@libredb\\/provider-(sdk|catalog)@/.exec(rest[0]) ?? [];
  const directory = planted === undefined ? rest[0] : path.join(import.meta.dirname, planted);
  const destination = rest[rest.indexOf("--pack-destination") + 1];
  const files = [];
  const walk = (relative) => {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : \`\${relative}/\${entry.name}\`;
      if (child === process.env.PLANTED_LEFT_OUT) continue;
      if (entry.isDirectory()) walk(child);
      else files.push({ path: child, size: statSync(path.join(directory, child)).size });
    }
  };
  walk("");
  const size = files.reduce((total, file) => total + file.size, 0);
  const { name, version } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  const filename = \`\${name.replace("@", "").replace("/", "-")}-\${version}.tgz\`;
  const bytes = tarballOf(
    ...files.map((file) => tarEntry(\`package/\${file.path}\`, readFileSync(path.join(directory, file.path)))),
  );
  writeFileSync(path.join(destination, filename), bytes);
  const integrity = \`sha512-\${createHash("sha512").update(bytes).digest("base64")}\`;
  console.log(JSON.stringify([{ name, size, unpackedSize: size, files, integrity, filename }]));
} else if (command !== "publish") {
  console.error(\`the fake npm has no \${command}\`);
  process.exit(2);
}
`;

/**
 * The fake node's own code: the child that signs is answered with a planted signature, after a line of the credentials
 * it sees in the log of the fake npm, and every other call goes to the real node.
 */
const FAKE_NODE = `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const [log, script, ...rest] = process.argv.slice(2);
const names = ${JSON.stringify(CREDENTIAL_NAMES)};
if (script.endsWith("sign-statement.mjs")) {
  appendFileSync(log, \`sign \${names.map((key) => \`\${key}=\${process.env[key] ?? "absent"}\`).join(" ")}\\n\`);
  process.stdout.write(${JSON.stringify(SIGNATURE)});
} else {
  process.exit(spawnSync(${JSON.stringify(Bun.which("node"))}, [script, ...rest], { stdio: "inherit" }).status ?? 1);
}
`;

/** The one SDK of the fake registry: its validator admits every manifest, and logs the credentials it sees. */
function plantFakeSdk(directory: string, log: string): void {
  write(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: SDK,
      version: "0.23.0",
      type: "module",
      exports: {
        "./manifest": "./manifest.js",
        "./manifest.schema.json": "./manifest.schema.json",
        "./calls": { types: "./calls.d.ts" },
      },
    }),
  );
  write(
    path.join(directory, "calls.d.ts"),
    "export interface ProviderModule { readonly impl: string }\nexport type FunctionAnswer = string;\n",
  );
  write(path.join(directory, "manifest.schema.json"), "{}");
  write(
    path.join(directory, "manifest.js"),
    `import { appendFileSync } from "node:fs";
const names = ${JSON.stringify(CREDENTIAL_NAMES)};
appendFileSync(${JSON.stringify(log)}, \`validate \${names.map((key) => \`\${key}=\${process.env[key] ?? "absent"}\`).join(" ")}\\n\`);
export const compileManifestValidator = () => ({ validate: () => ({ admitted: true }) });
`,
  );
}

/**
 * A fake `npm` and a fake `node` in their own directory, for the front of PATH, writing each call to `log` (see
 * `FAKE_NPM` and `FAKE_NODE`). On Windows a command resolves through PATHEXT, so the shims are `.cmd` files; elsewhere
 * they are executable scripts. Both run the fake's code with the Bun that runs this test, so no real npm is needed.
 */
function plantFakeNpm(log: string): string {
  const bin = temporary();
  plantFakeSdk(path.join(bin, "sdk"), log);
  for (const [name, code] of Object.entries({ npm: FAKE_NPM, node: FAKE_NODE })) {
    const script = path.join(bin, `fake-${name}.mjs`);
    write(script, code);
    if (process.platform === "win32") {
      write(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${script}" "${log}" %*\r\n`);
    } else {
      write(
        path.join(bin, name),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(log)} "$@"\n`,
      );
      chmodSync(path.join(bin, name), 0o755);
    }
  }
  return bin;
}

test("a catalog packed without one of its files is refused, and nothing is published", async () => {
  const saved = { PATH: process.env.PATH, PLANTED_LEFT_OUT: process.env.PLANTED_LEFT_OUT };
  try {
    for (const file of ["logos/alpha.svg", "logo-sources.json"]) {
      const root = plantRepository({ alpha: { native: false } });
      const published: string[] = [];
      process.env.PATH = `${plantFakeNpm(path.join(temporary(), "npm-calls.log"))}${path.delimiter}${saved.PATH ?? ""}`;
      process.env.PLANTED_LEFT_OUT = file;
      const refused = release({
        root,
        ...STAND_INS,
        dryRun: false,
        registry: registry([]),
        publish: (tarball) => published.push(tarball),
        log: () => {},
      });
      await expect(refused).rejects.toThrow(/^@libredb\/provider-catalog@1\.1\.0: the tarball holds /);
      expect(published).toEqual([]);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the registry's latest catalog is read with its needs.json, or with null where it was published before that file", () => {
  const bin = plantFakeNpm(path.join(temporary(), "npm-calls.log"));
  const catalog = path.join(bin, "catalog");
  write(path.join(catalog, "package.json"), JSON.stringify({ name: CATALOG, version: "1.7.0" }));
  write(path.join(catalog, "catalog.json"), "the planted catalog");
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved ?? ""}`;
  try {
    const { latestCatalog } = npmRegistry(NPM_11, temporary(), temporary());
    expect(latestCatalog()).toEqual({ version: "1.7.0", text: "the planted catalog", needs: null });
    write(path.join(catalog, "needs.json"), NO_NEEDS);
    expect(latestCatalog()).toEqual({ version: "1.7.0", text: "the planted catalog", needs: NO_NEEDS });
  } finally {
    process.env.PATH = saved;
  }
});

describe("the credentials of the calls", () => {
  test("npm publish is handed all four, the child that signs the OIDC request variables alone, and no other call any", async () => {
    const root = plantRepository({ alpha: { native: false } });
    write(path.join(root, "sdk/package.json"), JSON.stringify({ name: SDK, version: "0.23.0" }));
    const log = path.join(temporary(), "npm-calls.log");
    const bin = plantFakeNpm(log);
    const variables = [...CREDENTIAL_NAMES, "PATH", "CHANGESETS_OUTPUT"] as const;
    const saved = Object.fromEntries(variables.map((key) => [key, process.env[key]]));
    const planted = Object.fromEntries(CREDENTIAL_NAMES.map((key) => [key, `planted-${key}`]));
    Object.assign(process.env, planted);
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    delete process.env.CHANGESETS_OUTPUT;
    const original = console.log;
    console.log = () => {};
    let exitCode: number;
    try {
      exitCode = await main([], root);
    } finally {
      console.log = original;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(exitCode).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const absent = CREDENTIAL_NAMES.map((key) => `${key}=absent`).join(" ");
    const given = CREDENTIAL_NAMES.map((key) => `${key}=planted-${key}`).join(" ");
    const identity = CREDENTIAL_NAMES.map(
      (key) => `${key}=${key.startsWith("ACTIONS_ID_TOKEN_") ? `planted-${key}` : "absent"}`,
    ).join(" ");
    expect(calls).toEqual([
      `--version ${absent}`,
      // The provider, which is packed, and the SDK, whose version the registry holds.
      `view ${absent}`,
      `pack ${absent}`,
      `view ${absent}`,
      // The latest catalog, then the SDK's versions and its one tarball, whose validator is asked.
      `view ${absent}`,
      `view ${absent}`,
      `pack ${absent}`,
      `validate ${absent}`,
      // Studio's releases, and whether the registry holds the next catalog's version.
      `view ${absent}`,
      `view ${absent}`,
      `sign ${identity}`,
      `pack ${absent}`,
      `publish ${given}`,
      `publish ${given}`,
    ]);
  });
});

describe("the command line", () => {
  test("it takes nothing, --dry-run, or --dry-run with --all; anything else exits 2 with the usage line", async () => {
    expect(parseReleaseArguments([])).toEqual({ dryRun: false, all: false });
    expect(parseReleaseArguments(["--dry-run"])).toEqual({ dryRun: true, all: false });
    expect(parseReleaseArguments(["--dry-run", "--all"])).toEqual({ dryRun: true, all: true });
    expect(parseReleaseArguments(["--all", "--dry-run"])).toEqual({ dryRun: true, all: true });
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
    try {
      for (const argv of [["--dry"], ["--dry-run", "x"], ["publish"], ["--all"], ["--dry-run", "--all", "--all"]]) {
        expect(parseReleaseArguments(argv)).toBeNull();
        expect(await main(argv)).toBe(2);
      }
    } finally {
      console.error = original;
    }
    expect(errors).toEqual(Array(5).fill("Usage: bun scripts/release/publish.ts [--dry-run [--all]]"));
  });
});
