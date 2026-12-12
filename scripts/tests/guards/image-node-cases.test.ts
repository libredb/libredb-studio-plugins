/**
 * The image-node workflow (.github/workflows/image-node.yml) runs the runtime cases on the Node release of
 * libredb-studio's image, so its two inputs are held here:
 * - scripts/image-node-cases.json lists exactly the test files that name NODE_TRANSPORT_NODES or import a
 *   tests/helpers module that does, so a new runtime case cannot be left out and a removed one cannot linger;
 * - scripts/image-node-release.ts reads the release from the one `FROM node:<x.y.z>-<variant> AS runner` line of each
 *   Dockerfile and refuses a pair that disagrees, a missing runner stage, two of them and a release that is not exact.
 * Each rule is proven on planted input.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { imageNodeRelease } from "../../image-node-release";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const VARIABLE = "NODE_TRANSPORT_NODES";

/** The runtime cases of a tree given as path to text: the test files naming the variable or importing a helper that does. */
function runtimeCases(tree: ReadonlyMap<string, string>): string[] {
  const helpers = [...tree].filter(
    ([file, text]) => /\/tests\/helpers\/[^/]+\.ts$/.test(file) && text.includes(VARIABLE),
  );
  return [...tree]
    .filter(([file]) => file.endsWith(".test.ts") && /^(sdk|providers\/[^/]+)\/tests\//.test(file))
    .filter(
      ([file, text]) =>
        text.includes(VARIABLE) ||
        helpers.some(
          ([helper]) =>
            path.dirname(path.dirname(helper)) === file.slice(0, file.indexOf("/tests/") + "/tests".length) &&
            new RegExp(`from "(?:\\.\\./)+helpers/${path.basename(helper, ".ts")}"`).test(text),
        ),
    )
    .map(([file]) => file)
    .sort();
}

function repositoryTree(): Map<string, string> {
  const listed = spawnSync("git", ["ls-files", "sdk/tests", ":(glob)providers/*/tests/**"], {
    cwd: REPOSITORY_ROOT,
    encoding: "utf8",
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const files = listed.stdout.split("\n").filter((file) => file.endsWith(".ts"));
  return new Map(files.map((file) => [file, readFileSync(path.join(REPOSITORY_ROOT, file), "utf8")]));
}

const listed: string[] = JSON.parse(
  readFileSync(path.join(REPOSITORY_ROOT, "scripts/image-node-cases.json"), "utf8"),
).files;

describe("the image-node cases", () => {
  test("the list is exactly the tree's runtime cases, sorted", () => {
    expect(listed).toEqual([...listed].sort());
    expect(listed).toEqual(runtimeCases(repositoryTree()));
  });

  test("a pull request changing a listed file's package, or the SDK, runs the workflow", () => {
    const workflow = Bun.YAML.parse(
      readFileSync(path.join(REPOSITORY_ROOT, ".github/workflows/image-node.yml"), "utf8"),
    ) as { on: { pull_request: { paths: string[] } } };
    const paths = workflow.on.pull_request.paths;
    const packages = [...new Set(listed.map((file) => file.slice(0, file.indexOf("/tests/"))))];
    expect(packages.filter((dir) => !paths.includes(`${dir}/**`))).toEqual([]);
    expect(paths.filter((entry) => entry.startsWith("providers/") && !packages.includes(entry.slice(0, -3)))).toEqual(
      [],
    );
  });

  test("a planted case naming the variable, or importing a helper that does, is found", () => {
    const tree = new Map([
      ["providers/x/tests/unit/direct.test.ts", `process.env.${VARIABLE}`],
      ["providers/x/tests/helpers/runtimes.ts", `process.env.${VARIABLE}`],
      ["providers/x/tests/unit/through-helper.test.ts", 'import { binaries } from "../helpers/runtimes";'],
      ["providers/y/tests/unit/other-package.test.ts", 'import { binaries } from "../helpers/runtimes";'],
      ["providers/x/tests/unit/unrelated.test.ts", 'import { other } from "../helpers/other";'],
    ]);
    expect(runtimeCases(tree)).toEqual([
      "providers/x/tests/unit/direct.test.ts",
      "providers/x/tests/unit/through-helper.test.ts",
    ]);
  });
});

describe("the image's Node release", () => {
  const debian = "FROM node:26.14.0-trixie-slim AS deps\nFROM node:26.14.0-trixie-slim AS runner\n";
  const alpine = "FROM node:26.14.0-alpine3.23 AS runner\n";

  test("is read from the runner stages of both Dockerfiles", () => {
    expect(imageNodeRelease(debian, alpine)).toEqual({ release: "26.14.0" });
  });

  test("each broken rule is named", () => {
    expect(imageNodeRelease(debian, "FROM node:26.15.0-alpine3.23 AS runner\n")).toEqual({
      problem:
        "Dockerfile.alpine: its runner stage names '26.15.0' and Dockerfile's names 26.14.0; the two images must ship one Node release",
    });
    expect(imageNodeRelease("FROM node:26.14.0-trixie-slim AS deps\n", alpine)).toEqual({
      problem:
        "Dockerfile: the runner stage must be one FROM node:<major>.<minor>.<patch>-<variant> AS runner line; read ''",
    });
    expect(imageNodeRelease(`${debian}FROM node:26.14.0-trixie-slim AS runner\n`, alpine)).toEqual({
      problem:
        "Dockerfile: the runner stage must be one FROM node:<major>.<minor>.<patch>-<variant> AS runner line; read '26.14.0 26.14.0'",
    });
    expect(imageNodeRelease("FROM node:26-trixie-slim AS runner\n", alpine)).toEqual({
      problem:
        "Dockerfile: the runner stage must be one FROM node:<major>.<minor>.<patch>-<variant> AS runner line; read '26'",
    });
  });

  test("the command prints the release, exits 1 naming a problem and 2 on a wrong command line", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "image-node-release-"));
    try {
      writeFileSync(path.join(dir, "Dockerfile"), debian);
      writeFileSync(path.join(dir, "Dockerfile.alpine"), alpine);
      writeFileSync(path.join(dir, "Other.alpine"), "FROM node:24.1.0-alpine AS runner\n");
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [path.join(REPOSITORY_ROOT, "scripts/image-node-release.ts"), ...args], {
          cwd: dir,
          encoding: "utf8",
        });
      expect(run("Dockerfile", "Dockerfile.alpine")).toMatchObject({ status: 0, stdout: "26.14.0\n" });
      const disagreeing = run("Dockerfile", "Other.alpine");
      expect(disagreeing.status).toBe(1);
      expect(disagreeing.stderr).toContain("the two images must ship one Node release");
      expect(run("Dockerfile").status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
