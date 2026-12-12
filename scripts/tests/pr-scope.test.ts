/**
 * scripts/pr-scope.ts holds a pull request from outside the maintainers to one provider package (CONTRIBUTING.md):
 * the CI job "Pull Request Scope" (.github/workflows/ci.yml) feeds it the changed paths, the author's permission on
 * this repository and the repository the head branch lives in.
 * Each rule is proven on planted input, and the command line on its exit codes.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { changedProviders, scopeProblem } from "../pr-scope";
import { REPOSITORY_ROOT } from "./helpers/planted-root";

const REPOSITORY = "libredb/libredb-studio-plugins";
const FORK = "someone/libredb-studio-plugins";

const TWO_PROVIDERS = [
  "providers/postgres/src/provider.ts",
  "providers/postgres/tests/unit/provider.test.ts",
  "providers/redis/src/provider.ts",
  "bun.lock",
];

describe("the provider packages a pull request changes", () => {
  test("are each provider directory a changed path lies under, once, in order", () => {
    expect(changedProviders(TWO_PROVIDERS)).toEqual(["postgres", "redis"]);
  });

  test("leave out the SDK, the root files and a path that only starts like a provider", () => {
    expect(
      changedProviders(["sdk/src/index.ts", "README.md", "providers-notes.md", "providers/README.md", ""]),
    ).toEqual([]);
  });
});

describe("the scope rule", () => {
  test("lets a fork change one provider package, with the SDK and the root files", () => {
    expect(
      scopeProblem({
        changed: ["providers/postgres/src/provider.ts", "sdk/src/index.ts", "bun.lock"],
        permission: "read",
        headRepository: FORK,
        repository: REPOSITORY,
      }),
    ).toBeUndefined();
  });

  test("refuses a fork that changes two provider packages, naming them", () => {
    expect(
      scopeProblem({ changed: TWO_PROVIDERS, permission: "read", headRepository: FORK, repository: REPOSITORY }),
    ).toBe(
      "This pull request changes 2 provider packages (postgres, redis). A pull request from outside the maintainers changes one provider package: open one pull request per provider (CONTRIBUTING.md).",
    );
  });

  test("refuses it when the author holds triage, or the fork is gone", () => {
    for (const [permission, headRepository] of [
      ["triage", FORK],
      ["none", ""],
    ] as const) {
      expect(scopeProblem({ changed: TWO_PROVIDERS, permission, headRepository, repository: REPOSITORY })).toBeString();
    }
  });

  test("lets a maintainer change several provider packages from a fork", () => {
    for (const permission of ["write", "maintain", "admin"]) {
      expect(
        scopeProblem({ changed: TWO_PROVIDERS, permission, headRepository: FORK, repository: REPOSITORY }),
      ).toBeUndefined();
    }
  });

  test("lets a branch of this repository change several, since pushing it takes write access", () => {
    expect(
      scopeProblem({ changed: TWO_PROVIDERS, permission: "none", headRepository: REPOSITORY, repository: REPOSITORY }),
    ).toBeUndefined();
  });
});

describe("the command line", () => {
  function run(args: string[], input: string) {
    return spawnSync("bun", [path.join(REPOSITORY_ROOT, "scripts/pr-scope.ts"), ...args], {
      input,
      encoding: "utf8",
    });
  }

  test("exits 0 for a pull request in scope", () => {
    const result = run(["read", FORK, REPOSITORY], "providers/postgres/src/provider.ts\nbun.lock\n");
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("exits 1 with the reason for one out of scope", () => {
    const result = run(["read", FORK, REPOSITORY], `${TWO_PROVIDERS.join("\n")}\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("changes 2 provider packages (postgres, redis)");
  });

  test("exits 2 for any other command line", () => {
    expect(run(["read", FORK], "").status).toBe(2);
  });
});
