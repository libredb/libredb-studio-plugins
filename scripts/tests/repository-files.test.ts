/**
 * The repository's own files that a reader or GitHub reads, held to the facts they state.
 *
 * - README.md lists every provider package, by its package.json name and its directory, in the order
 *   `scripts/workspace-packages.mjs` gives, so a package added or removed fails here until the list follows.
 * - The bug form asks for the package, its version and Studio's version, and the feature form for the package, each
 *   as a required field; the template chooser points a vulnerability to the private advisory form SECURITY.md names.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PROVIDERS_DIRECTORY, workspacePackageDirectories } from "../workspace-packages.mjs";

const ROOT = path.resolve(import.meta.dir, "../..");
const ADVISORY_FORM = "https://github.com/libredb/libredb-studio-plugins/security/advisories/new";

type Yaml = Record<string, unknown>;

function read(file: string): string {
  return readFileSync(path.join(ROOT, file), "utf8");
}

function readYaml(file: string): Yaml {
  return Bun.YAML.parse(read(file)) as Yaml;
}

const PROVIDERS = workspacePackageDirectories(ROOT).filter((directory) =>
  directory.startsWith(`${PROVIDERS_DIRECTORY}/`),
);

describe("README.md", () => {
  test("lists every provider package by its name and directory", () => {
    const lines = read("README.md").split("\n");
    const listed = lines.filter((line) => /^- \[`@libredb\/provider-/.test(line));
    const expected = PROVIDERS.map((directory) => {
      const name = String((JSON.parse(read(`${directory}/package.json`)) as { name: string }).name);
      return `- [\`${name}\`](${directory}/)`;
    });
    expect(expected.length).toBeGreaterThan(0);
    expect(listed).toEqual(expected);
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
