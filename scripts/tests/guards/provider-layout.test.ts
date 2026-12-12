/**
 * Every type-id a provider manifest of this repository declares keeps its provider triad: its code and its integration
 * test in the provider package `providers/<name>/` whose `libredb-provider.json` declares it, each type-id declared by
 * exactly one package.
 *
 * `scripts/tests/helpers/provider-layout.ts` says where each leg is and why each refusal exists. The first two tests run
 * it over every engine the repository's manifests declare, so a provider that lands without its integration test fails
 * here by name; every other case is planted in a throwaway root, because the repository holds none of the refusals.
 * Ported from libredb-studio's tests/unit/helpers/provider-layout.test.ts and tests/unit/db/provider-triad.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot } from "../helpers/planted-root";
import { providerTriad, providerTriadViolations } from "../helpers/provider-layout";

const CODE = "export {};\n";
const DOC = "# Placeholder\n";

const roots: string[] = [];

function root(files: Readonly<Record<string, string>>): string {
  const made = plantedRoot({ copy: [], workspaces: true, linkNodeModules: false, files });
  roots.push(made);
  return made;
}

afterEach(() => {
  for (const made of roots.splice(0)) removePlantedRoot(made);
});

function manifest(name: string): string {
  return `${JSON.stringify({ name: `@libredb/${name}`, private: true })}\n`;
}

/** Every engine id the repository's provider manifests declare, in package directory order. */
function repositoryTypeIds(): string[] {
  const ids = providerPackageDirectories(REPOSITORY_ROOT).flatMap((directory: string) => {
    const file = path.join(REPOSITORY_ROOT, ...directory.split("/"), "libredb-provider.json");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { readonly engines: readonly { readonly id: string }[] };
    return parsed.engines.map(({ id }) => id);
  });
  if (ids.length === 0)
    throw new Error("the repository's provider manifests declare no engine, so these tests test nothing");
  return ids;
}

describe("the repository", () => {
  const types = repositoryTypeIds();

  test("every declared type-id has its code and integration test in the provider package that declares it", () => {
    expect(providerTriadViolations(REPOSITORY_ROOT, types)).toEqual([]);
  });

  test("the triad resolves every declared type-id", () => {
    expect(types.map((type) => providerTriad(REPOSITORY_ROOT, type).type)).toEqual(types);
  });
});

/**
 * A complete provider package for `type`, whose provider manifest declares `type` stating `data` as its statement
 * language data.
 */
function providerPackage(type: string, data: { readonly name: string } | null = null): Record<string, string> {
  const directory = `providers/${type}`;
  return {
    [`${directory}/package.json`]: manifest(`provider-${type}`),
    [`${directory}/libredb-provider.json`]: `${JSON.stringify({ engines: [{ id: type, statementLanguageData: data }] })}\n`,
    [`${directory}/src/index.ts`]: CODE,
    [`${directory}/tests/integration/${type}-provider.test.ts`]: CODE,
  };
}

/**
 * A complete provider package in `providers/<directoryId>/`, whose provider manifest declares each key of `engines` in order, stating its value as that engine's statement language data, and which holds
 * each declared type-id's integration test.
 */
function providerPackageServing(
  directoryId: string,
  engines: Readonly<Record<string, { readonly name: string } | null>>,
): Record<string, string> {
  const directory = `providers/${directoryId}`;
  const declared = Object.entries(engines).map(([id, data]) => ({ id, statementLanguageData: data }));
  return {
    [`${directory}/package.json`]: manifest(`provider-${directoryId}`),
    [`${directory}/libredb-provider.json`]: `${JSON.stringify({ engines: declared })}\n`,
    [`${directory}/src/index.ts`]: CODE,
    ...Object.fromEntries(
      Object.keys(engines).map((id) => [`${directory}/tests/integration/${id}-provider.test.ts`, CODE]),
    ),
  };
}

function without(files: Record<string, string>, ...removed: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(files).filter(([file]) => !removed.includes(file)));
}

/** The message `providerTriad` throws, so each case can match its substrings. */
function refusal(made: string, type: string): string {
  try {
    providerTriad(made, type);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`providerTriad(${type}) resolved, but this case expects a refusal`);
}

describe("the package layout", () => {
  test("resolves a complete provider package", () => {
    const made = root(providerPackage("snowflake"));
    const directory = path.join(made, "providers", "snowflake");

    expect(providerTriad(made, "snowflake")).toEqual({
      type: "snowflake",
      code: path.join(directory, "src"),
      integrationTest: path.join(directory, "tests", "integration", "snowflake-provider.test.ts"),
    });
  });

  test("a provider package with no doc resolves", () => {
    const made = root(providerPackage("snowflake"));

    expect(Object.keys(providerTriad(made, "snowflake")).sort()).toEqual(["code", "integrationTest", "type"]);
  });

  test("a type-id no provider package declares is refused", () => {
    const made = root(providerPackage("snowflake"));

    expect(refusal(made, "acmeunserved")).toBe(
      "acmeunserved is declared by no provider package: no providers/<name>/libredb-provider.json declares an engine acmeunserved.",
    );
  });
});

describe("missing legs", () => {
  const pkg = providerPackage("snowflake");

  test.each([
    {
      label: "a package without its integration test",
      files: without(pkg, "providers/snowflake/tests/integration/snowflake-provider.test.ts"),
      named: ["providers/snowflake/tests/integration/snowflake-provider.test.ts"],
    },
    {
      label: "a package without its provider manifest",
      files: without(pkg, "providers/snowflake/libredb-provider.json"),
      named: ["providers/snowflake/libredb-provider.json"],
    },
    {
      label: "a package without its src directory",
      files: without(pkg, "providers/snowflake/src/index.ts"),
      named: ["providers/snowflake/src"],
    },
    {
      label: "an empty root",
      files: {},
      named: ["snowflake is declared by no provider package"],
    },
  ])("$label", ({ files, named }) => {
    const message = refusal(root(files), "snowflake");

    for (const part of named) expect(message).toContain(part);
  });
});

describe("a package serves each type-id its manifest declares", () => {
  const ALPHA = "providers/alpha";
  const pair = providerPackageServing("alpha", { alpha: null, beta: null });

  test("a package serves each type-id its manifest declares", () => {
    const made = root(pair);
    const directory = path.join(made, "providers", "alpha");

    expect([providerTriad(made, "alpha"), providerTriad(made, "beta")]).toEqual([
      {
        type: "alpha",
        code: path.join(directory, "src"),
        integrationTest: path.join(directory, "tests", "integration", "alpha-provider.test.ts"),
      },
      {
        type: "beta",
        code: path.join(directory, "src"),
        integrationTest: path.join(directory, "tests", "integration", "beta-provider.test.ts"),
      },
    ]);
  });

  test("the second type-id's integration test is required", () => {
    const made = root(without(pair, `${ALPHA}/tests/integration/beta-provider.test.ts`));

    expect(refusal(made, "beta")).toBe(`beta: ${ALPHA}/tests/integration/beta-provider.test.ts is missing.`);
  });

  test("a type-id two packages declare is refused", () => {
    const made = root({ ...pair, ...providerPackageServing("gamma", { gamma: null, beta: null }) });

    expect(refusal(made, "beta")).toBe(
      `beta is declared by more than one provider package: ${ALPHA}, providers/gamma. Each type-id is declared by exactly one package.`,
    );
  });

  test("an integration test for a type-id the package's manifest does not declare is refused", () => {
    const made = root({
      ...pair,
      ...providerPackage("gamma"),
      [`${ALPHA}/tests/integration/gamma-provider.test.ts`]: CODE,
    });
    const line = `${ALPHA} holds tests/integration/gamma-provider.test.ts, but ${ALPHA}/libredb-provider.json declares no engine gamma: a package's integration tests are for the type-ids its provider manifest declares.`;

    expect(refusal(made, "alpha")).toBe(line);
    expect(refusal(made, "beta")).toBe(line);
    // Gamma's own resolution names the same line from the other side, the loop over every workspace package.
    expect(refusal(made, "gamma").split("\n")).toContain(line);
  });

  test("a directory whose own type-id its manifest does not declare is refused", () => {
    const made = root(providerPackageServing("delta", { beta: null }));

    expect(refusal(made, "beta")).toBe(
      "providers/delta is named for delta, but providers/delta/libredb-provider.json declares no engine delta: a provider package's directory names one of the type-ids its manifest declares.",
    );
  });

  test("a package test named for no engine id is not a type-id's integration test", () => {
    const made = root({ ...pair, [`${ALPHA}/tests/integration/agent-provider.test.ts`]: CODE });

    expect(providerTriadViolations(made, ["alpha", "beta"])).toEqual([]);
  });

  test("a package's own fault is listed once by providerTriadViolations", () => {
    const made = root({
      ...pair,
      ...providerPackage("gamma"),
      [`${ALPHA}/tests/integration/gamma-provider.test.ts`]: CODE,
    });

    expect(providerTriadViolations(made, ["alpha", "beta"])).toEqual([
      `${ALPHA} holds tests/integration/gamma-provider.test.ts, but ${ALPHA}/libredb-provider.json declares no engine gamma: a package's integration tests are for the type-ids its provider manifest declares.`,
    ]);
  });

  test("a stray doc file in a package claims no type-id", () => {
    const made = root({
      ...providerPackage("elasticsearch"),
      "providers/elasticsearch/docs/libredb.md": DOC,
      ...providerPackage("libredb"),
    });

    expect(providerTriad(made, "libredb").code).toBe(path.join(made, "providers", "libredb", "src"));
  });

  test("refuses a package named for no type-id that holds a type-id's integration test", () => {
    const made = root({
      "providers/search/package.json": manifest("provider-search"),
      "providers/search/src/index.ts": CODE,
      "providers/search/tests/integration/elasticsearch-provider.test.ts": CODE,
    });
    const message = refusal(made, "elasticsearch");

    expect(message.split("\n")).toContain(
      "providers/search holds tests/integration/elasticsearch-provider.test.ts, but providers/search holds no libredb-provider.json to declare an engine elasticsearch: a package's integration tests are for the type-ids its provider manifest declares.",
    );
  });

  test("a package that holds no type-id's integration test claims nothing", () => {
    const made = root({
      "sdk/package.json": manifest("provider-sdk"),
      "sdk/src/index.ts": CODE,
      "sdk/docs/README.md": DOC,
      ...providerPackage("libredb"),
    });

    expect(providerTriadViolations(made, ["libredb"])).toEqual([]);
  });
});

describe("providerTriadViolations", () => {
  test("lists each type-id's problems", () => {
    const made = root(
      without(providerPackage("postgres"), "providers/postgres/tests/integration/postgres-provider.test.ts"),
    );
    const violations = providerTriadViolations(made, ["libredb", "postgres"]);

    expect(violations).toEqual([
      expect.stringContaining("libredb is declared by no provider package"),
      expect.stringContaining("providers/postgres/tests/integration/postgres-provider.test.ts"),
    ]);
  });

  test("is empty when every type-id resolves", () => {
    const made = root({ ...providerPackage("libredb"), ...providerPackage("postgres") });

    expect(providerTriadViolations(made, ["libredb", "postgres"])).toEqual([]);
  });
});
