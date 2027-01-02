/**
 * The repository's GitHub workflows hold the rules a pull request's code may not loosen, read from each
 * `.github/workflows/*.yml` file parsed as YAML (actionlint is not part of the toolchain, so this test is what reads
 * them before GitHub does):
 * - the workflow's `permissions` are exactly `contents: read`, and a job states its own only where
 *   `JOB_PERMISSIONS` names it with the reason;
 * - no workflow is triggered by `pull_request_target`, which runs with the base repository's token and secrets;
 * - a workflow a pull request triggers names no secret but `GITHUB_TOKEN`;
 * - every action a step uses from another repository is pinned by a full 40-character commit SHA;
 * - every job states `timeout-minutes`, so a hung step ends;
 * - the release starts by a push to main and by hand, and by nothing else.
 * Each rule is proven on a planted workflow.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const WORKFLOWS = ".github/workflows";

/** The jobs that state permissions of their own, by `<file>#<job>`, with the reason. */
const JOB_PERMISSIONS: Readonly<Record<string, string>> = {
  "release.yml#release":
    "publishes to npm by trusted publishing (id-token), and writes tags, releases and the Version Packages pull request",
};

/** A remote action pinned by a full commit SHA: `owner/repo[/path]@<40 hex>`. */
const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/;

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The trigger names of a workflow's `on`, whatever its form. */
function triggers(on: unknown): string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  return isMapping(on) ? Object.keys(on) : [];
}

/** Every rule a workflow's text breaks, each naming the file and, where it applies, the job. */
function workflowProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  const workflow = Bun.YAML.parse(text) as Mapping;
  const permissions = workflow.permissions;
  if (!isMapping(permissions) || Object.keys(permissions).join() !== "contents" || permissions.contents !== "read") {
    problems.push(`${file}: the workflow's permissions are not exactly contents: read`);
  }
  const on = triggers(workflow.on);
  if (on.includes("pull_request_target")) problems.push(`${file}: it is triggered by pull_request_target`);
  if (on.includes("pull_request")) {
    for (const match of text.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (match[1] !== "GITHUB_TOKEN")
        problems.push(`${file}: a pull request runs it, and it names secrets.${match[1]}`);
    }
  }
  const jobs = isMapping(workflow.jobs) ? workflow.jobs : {};
  for (const [name, job] of Object.entries(jobs)) {
    if (!isMapping(job)) continue;
    const at = `${file}#${name}`;
    if (Object.hasOwn(job, "permissions") && JOB_PERMISSIONS[at] === undefined) {
      problems.push(`${at}: the job states its own permissions, and JOB_PERMISSIONS does not name it`);
    }
    if (typeof job.uses !== "string" && !Number.isInteger(job["timeout-minutes"])) {
      problems.push(`${at}: the job states no timeout-minutes`);
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      const uses = isMapping(step) ? step.uses : undefined;
      if (typeof uses !== "string" || uses.startsWith("./") || uses.startsWith("docker://")) continue;
      if (!PINNED.test(uses)) problems.push(`${at}: the action ${uses} is not pinned by a full commit SHA`);
    }
  }
  return problems;
}

const files = readdirSync(path.join(REPOSITORY_ROOT, WORKFLOWS))
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .sort();

describe("the repository's workflows", () => {
  test("every workflow holds the rules", () => {
    expect(files.length).toBeGreaterThan(0);
    const problems = files.flatMap((name) =>
      workflowProblems(name, readFileSync(path.join(REPOSITORY_ROOT, WORKFLOWS, name), "utf8")),
    );
    expect(problems).toEqual([]);
  });

  test("every JOB_PERMISSIONS entry names a job that states permissions", () => {
    for (const at of Object.keys(JOB_PERMISSIONS)) {
      const [file, job] = at.split("#") as [string, string];
      const workflow = Bun.YAML.parse(readFileSync(path.join(REPOSITORY_ROOT, WORKFLOWS, file), "utf8")) as Mapping;
      const jobs = workflow.jobs as Mapping;
      expect({ at, states: isMapping(jobs[job]) && Object.hasOwn(jobs[job] as Mapping, "permissions") }).toEqual({
        at,
        states: true,
      });
    }
  });
});

/** Whether a release workflow starts by a push to main and by hand, and by nothing else. */
function startsAsRelease(text: string): boolean {
  const on = (Bun.YAML.parse(text) as Mapping).on;
  return Bun.deepEquals(on, { push: { branches: ["main"] }, workflow_dispatch: null }, true);
}

describe("the release workflow", () => {
  const release = readFileSync(path.join(REPOSITORY_ROOT, WORKFLOWS, "release.yml"), "utf8");

  // A signature of the catalog names this workflow file and the repository it lies in, whoever started it: with a
  // workflow_call trigger, a workflow of another repository could call it and would sign with this repository's name.
  test("starts by a push to main and by hand, and by nothing else", () => {
    expect(startsAsRelease(release)).toBe(true);
    for (const other of ["workflow_call:", "workflow_run:\n    workflows: [CI]", "pull_request:", "schedule: []"]) {
      expect([
        other,
        startsAsRelease(release.replace("  workflow_dispatch:\n", `  workflow_dispatch:\n  ${other}\n`)),
      ]).toEqual([other, false]);
    }
    expect(startsAsRelease(release.replace("      - main\n", "      - main\n      - next\n"))).toBe(false);
  });
});

describe("a planted workflow", () => {
  const good = `name: Planted
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: ./.github/actions/setup-npm
      - run: echo \${{ secrets.GITHUB_TOKEN }}
`;

  test("that holds every rule has no problem", () => {
    expect(workflowProblems("planted.yml", good)).toEqual([]);
  });

  test("each broken rule is named", () => {
    expect(workflowProblems("planted.yml", good.replace("  contents: read", "  contents: write"))).toEqual([
      "planted.yml: the workflow's permissions are not exactly contents: read",
    ]);
    expect(
      workflowProblems("planted.yml", good.replace("  contents: read", "  contents: read\n  actions: read")),
    ).toEqual(["planted.yml: the workflow's permissions are not exactly contents: read"]);
    expect(workflowProblems("planted.yml", good.replace("  pull_request:", "  pull_request_target:"))).toEqual([
      "planted.yml: it is triggered by pull_request_target",
    ]);
    expect(workflowProblems("planted.yml", good.replace("secrets.GITHUB_TOKEN", "secrets.NPM_TOKEN"))).toEqual([
      "planted.yml: a pull request runs it, and it names secrets.NPM_TOKEN",
    ]);
    expect(
      workflowProblems(
        "planted.yml",
        good.replace("    timeout-minutes: 5\n", "    timeout-minutes: 5\n    permissions:\n      id-token: write\n"),
      ),
    ).toEqual(["planted.yml#check: the job states its own permissions, and JOB_PERMISSIONS does not name it"]);
    expect(workflowProblems("planted.yml", good.replace("    timeout-minutes: 5\n", ""))).toEqual([
      "planted.yml#check: the job states no timeout-minutes",
    ]);
    for (const reference of ["actions/checkout@v7", "actions/checkout@3d3c42e5", "actions/checkout"]) {
      expect(
        workflowProblems(
          "planted.yml",
          good.replace("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", reference),
        ),
      ).toEqual([`planted.yml#check: the action ${reference} is not pinned by a full commit SHA`]);
    }
  });
});
