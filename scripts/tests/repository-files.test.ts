/**
 * The repository's own files that a reader or GitHub reads, held to the facts they state.
 *
 * - README.md lists every provider package, by its package.json name and its directory, in the order
 *   `scripts/workspace-packages.mjs` gives, with its engines and their compatible products as `bun run products:write`
 *   writes them, so a package or a product added, removed or renamed fails here until the list follows.
 * - The bug form asks for the package, its version and Studio's version, and the feature form for the package, each
 *   as a required field; the template chooser points a vulnerability to the private advisory form SECURITY.md names.
 * - Dependabot reads every workspace package: one bun entry whose directories are the SDK and every provider package,
 *   with one group, so a run opens one pull request per package, and a limit on open pull requests no lower than the
 *   number of packages; and one bun entry for the root that leaves the workspace packages out, so a dependency is
 *   proposed once per package and once for the root, never twice. The first entry ignores protobufjs majors while
 *   @grpc/proto-loader accepts only protobufjs 7.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { withPackageList, workspaceProviders } from "../release/products";
import { PROVIDERS_DIRECTORY, SDK_DIRECTORY, workspacePackageDirectories } from "../workspace-packages.mjs";

const ROOT = path.resolve(import.meta.dir, "../..");
const ADVISORY_FORM = "https://github.com/libredb/libredb-studio-plugins/security/advisories/new";

type Yaml = Record<string, unknown>;

function read(file: string): string {
  return readFileSync(path.join(ROOT, file), "utf8");
}

function readYaml(file: string): Yaml {
  return Bun.YAML.parse(read(file)) as Yaml;
}

const PACKAGES = workspacePackageDirectories(ROOT);
const PROVIDERS = PACKAGES.filter((directory) => directory.startsWith(`${PROVIDERS_DIRECTORY}/`));

describe("README.md", () => {
  test("lists every provider package by its name and directory", () => {
    const lines = read("README.md").split("\n");
    const listed = lines
      .filter((line) => /^- \[`@libredb\/provider-/.test(line))
      .map((line) => line.slice(0, line.indexOf("): ") + 1));
    const expected = PROVIDERS.map((directory) => {
      const name = String((JSON.parse(read(`${directory}/package.json`)) as { name: string }).name);
      return `- [\`${name}\`](${directory}/)`;
    });
    expect(expected.length).toBeGreaterThan(0);
    expect(listed).toEqual(expected);
  });

  test("lists the engines and the compatible products of every manifest, as `bun run products:write` writes them", () => {
    expect(read("README.md")).toBe(withPackageList(read("README.md"), workspaceProviders(ROOT)));
  });
});

describe("the issue forms", () => {
  type Field = { type: string; id?: string; validations?: { required?: boolean } };

  function requiredIds(file: string): string[] {
    const form = readYaml(file) as { body: Field[] };
    return form.body.filter((field) => field.validations?.required === true).map((field) => String(field.id));
  }

  test("a bug asks for the package, its version and Studio's version", () => {
    expect(requiredIds(".github/ISSUE_TEMPLATE/bug_report.yml")).toEqual(
      expect.arrayContaining(["package", "package-version", "studio-version"]),
    );
  });

  test("a feature request asks for the package", () => {
    expect(requiredIds(".github/ISSUE_TEMPLATE/feature_request.yml")).toEqual(expect.arrayContaining(["package"]));
  });

  test("the chooser sends a vulnerability to the private advisory form SECURITY.md names", () => {
    const config = readYaml(".github/ISSUE_TEMPLATE/config.yml") as {
      blank_issues_enabled: boolean;
      contact_links: { url: string }[];
    };
    expect(config.blank_issues_enabled).toBe(false);
    expect(config.contact_links.map((link) => link.url)).toContain(ADVISORY_FORM);
    expect(read("SECURITY.md")).toContain(ADVISORY_FORM);
  });
});

describe(".github/dependabot.yml", () => {
  type Update = {
    "package-ecosystem": string;
    directory?: string;
    directories?: string[];
    "exclude-paths"?: string[];
    "open-pull-requests-limit"?: number;
    groups?: Record<string, { patterns?: string[] }>;
    ignore?: { "dependency-name": string; "update-types"?: string[] }[];
  };

  const updates = (readYaml(".github/dependabot.yml") as { updates: Update[] }).updates;
  const bun = updates.filter((update) => update["package-ecosystem"] === "bun");

  test("one bun entry reads the SDK and every provider package, one pull request per package", () => {
    const perPackage = bun.filter((update) => update.directories !== undefined);
    expect(perPackage.length).toBe(1);
    const [entry] = perPackage;
    expect(entry.directories).toEqual([`/${SDK_DIRECTORY}`, `/${PROVIDERS_DIRECTORY}/*`]);
    expect(Object.values(entry.groups ?? {}).map((group) => group.patterns)).toEqual([["*"]]);
    expect(entry["open-pull-requests-limit"]).toBeGreaterThanOrEqual(PACKAGES.length);
  });

  test("one bun entry reads the root and leaves every workspace package out", () => {
    const root = bun.filter((update) => update.directory === "/");
    expect(root.length).toBe(1);
    expect(root[0]["exclude-paths"]).toEqual([`${SDK_DIRECTORY}/**`, `${PROVIDERS_DIRECTORY}/**`]);
    expect(bun.length).toBe(2);
  });

  test("a protobufjs major is left out while the pinned @grpc/proto-loader does not accept it", () => {
    const ignored = bun.filter((update) => update.directories !== undefined).flatMap((update) => update.ignore ?? []);
    expect(ignored).toEqual([{ "dependency-name": "protobufjs", "update-types": ["version-update:semver-major"] }]);
    // Once proto-loader's own range moves past 7, the rule has no reason left: this fails, and the rule goes with it.
    const loader = createRequire(path.join(ROOT, SDK_DIRECTORY, "package.json")).resolve(
      "@grpc/proto-loader/package.json",
    );
    const { dependencies } = JSON.parse(readFileSync(loader, "utf8")) as { dependencies: Record<string, string> };
    expect(dependencies.protobufjs).toMatch(/^\^7\.\d+\.\d+$/);
  });

  test("a major of the two pinned proxy agents is left out while the SQL Server package's login library does not accept it", () => {
    const ignored = bun.filter((update) => update.directory === "/").flatMap((update) => update.ignore ?? []);
    const agents = ["http-proxy-agent", "https-proxy-agent"];
    expect(ignored).toEqual(
      agents.map((name) => ({ "dependency-name": name, "update-types": ["version-update:semver-major"] })),
    );
    // Once that library's own ranges move past 7, the pins and the rule have no reason left, and they go together.
    const runtime = createRequire(path.join(ROOT, PROVIDERS_DIRECTORY, "mssql", "package.json")).resolve(
      "@typespec/ts-http-runtime/package.json",
    );
    const { dependencies } = JSON.parse(readFileSync(runtime, "utf8")) as { dependencies: Record<string, string> };
    for (const name of agents) expect(dependencies[name]).toMatch(/^\^7\.\d+\.\d+$/);
  });
});
