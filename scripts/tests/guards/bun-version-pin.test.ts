/**
 * The Bun version lives in one place, package.json's `packageManager`, and everything else either reads it or repeats
 * it where reading is impossible.
 * - Every `oven-sh/setup-bun` step reads it through `bun-version-file: package.json` and names no version of its own.
 *   The action treats a file it cannot read as a warning and then installs the latest Bun, so each such step comes
 *   after a plain checkout of this repository, and the step directly after it holds only a name and the run of
 *   scripts/check-bun-version.ts, in a job without continue-on-error, so it fails the job when the Bun it installed is
 *   not the pinned one: the half of the guard a static test cannot see.
 * - setup-bun appears only as such a step: every workflow line that uses setup-bun, in any case or under any owner, is
 *   one of the steps read above, and no other file under .github names it, so no composite action wraps it.
 * - No workflow or action installs or replaces Bun any other way, in any case and across backslash-continued lines:
 *   no package manager or installer naming bun, no `bun upgrade` and no bun installing itself, no oven-sh/bun
 *   download, no bun-download-url input, no install script and no oven/bun image.
 * - An image cannot read package.json, so every oven/bun image of a tracked text file, today the RabbitMQ fixture's
 *   seed, names the pinned version and is fixed by digest.
 * - `bun run gate` runs the check first, and AGENTS.md and README.md name the pinned version.
 * - `bun run lint` runs the check first too: on a Bun before 1.5, `bun lint` is not a built-in, so it runs the `lint`
 *   script again, without end, and the check stops that chain with a sentence at its first level.
 * The workflow rules are proven on planted workflows, read with Bun.YAML.parse as workflow-hygiene.test.ts reads them.
 * Ported from libredb-studio's tests/unit/bun-version-pin.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const WORKFLOWS = ".github/workflows";
const CHECK = "bun scripts/check-bun-version.ts";
const CHECKOUT_REDIRECTS = ["path", "repository", "ref", "sparse-checkout"] as const;

/** A tool that installs or runs a package: any line where one is followed by the word bun names a way to get Bun. */
const INSTALLER = "npm|npx|pnpm|pnpx|yarn|bunx|brew|scoop|choco|winget|mise|asdf|volta|proto";
/**
 * What names, fetches, installs or replaces a Bun build in a workflow or an action, other than the packageManager read,
 * in any case: a versioned bun, a release asset, a setup-bun input, an image, the oven-sh/bun repository or its
 * Oven-sh.Bun package, an install script, a package manager naming bun, `bun upgrade`, and bun installing itself.
 */
const BUN_VERSION_LITERAL = new RegExp(
  [
    String.raw`\bbun@\d+\.\d`,
    String.raw`\bbun-v\d`,
    String.raw`\bbun-version\s*:`,
    String.raw`\bbun-download-url\s*:`,
    String.raw`\boven\/bun\b`,
    String.raw`\boven-sh[/.]bun\b`,
    String.raw`\bbun\.(?:sh|com)\/install\b`,
    String.raw`\b(?:${INSTALLER})\b[^\n]*\bbun\b`,
    String.raw`\bbun\s+upgrade\b`,
    String.raw`\bbun\s+(?:add|install|i|x)\b[^\n]*\sbun(?:@|\s|$)`,
  ].join("|"),
  "i",
);
/** A `uses:` line that names setup-bun under any owner, in any case, or as a local action's path. */
const SETUP_BUN_USES = /uses\s*:.*setup-bun/i;
/** An oven/bun image reference: `oven/bun` with any tag or digest, `docker.io/oven/bun` and the rest included. */
const BUN_IMAGE = /\boven\/bun(?![\w.-])[^\s"'`]*/g;

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pinnedVersion(): string {
  const { packageManager } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as {
    packageManager?: unknown;
  };
  const match = typeof packageManager === "string" ? /^bun@(\d+\.\d+\.\d+)$/.exec(packageManager) : null;
  if (!match) throw new Error(`package.json packageManager is ${JSON.stringify(packageManager)}, not bun@<x.y.z>`);
  return match[1] as string;
}

/** The text of every tracked file whose path matches `pattern`, by path. */
function tracked(pattern: RegExp): { file: string; text: string }[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: REPOSITORY_ROOT, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && pattern.test(file))
    .sort()
    .map((file) => ({ file, text: readFileSync(path.join(REPOSITORY_ROOT, file), "utf8") }));
}

function isPlainCheckout(step: unknown): boolean {
  if (!isMapping(step) || typeof step.uses !== "string" || !step.uses.startsWith("actions/checkout@")) return false;
  const inputs = isMapping(step.with) ? step.with : {};
  return CHECKOUT_REDIRECTS.every((input) => !Object.hasOwn(inputs, input));
}

function isSetupBun(step: unknown): step is Mapping {
  return isMapping(step) && typeof step.uses === "string" && step.uses.startsWith("oven-sh/setup-bun@");
}

/** Every rule a workflow's setup-bun steps break, each naming the file, the job and the step's position in it. */
function setupBunProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  const workflow = Bun.YAML.parse(text) as Mapping;
  const jobs = isMapping(workflow.jobs) ? workflow.jobs : {};
  let read = 0;
  for (const [name, job] of Object.entries(jobs)) {
    const steps = isMapping(job) && Array.isArray(job.steps) ? (job.steps as unknown[]) : [];
    const setupSteps = steps.filter(isSetupBun);
    if (setupSteps.length > 0 && isMapping(job) && Object.hasOwn(job, "continue-on-error")) {
      problems.push(`${file}#${name}: the job sets continue-on-error, so its Bun version check cannot fail it`);
    }
    read += setupSteps.length;
    steps.forEach((step, index) => {
      if (!isSetupBun(step)) return;
      const at = `${file}#${name} step ${index + 1}`;
      const inputs = isMapping(step.with) ? step.with : {};
      if (inputs["bun-version-file"] !== "package.json" || Object.keys(inputs).join() !== "bun-version-file") {
        problems.push(
          `${at}: setup-bun's inputs are ${JSON.stringify(inputs)}, not exactly bun-version-file: package.json`,
        );
      }
      if (!steps.slice(0, index).some(isPlainCheckout)) {
        problems.push(
          `${at}: no plain checkout of this repository comes before setup-bun, so package.json is not read`,
        );
      }
      // Only a name beside the command: `if`, `continue-on-error`, `shell` or anything else could keep it from failing.
      const next = steps[index + 1];
      if (
        !isMapping(next) ||
        next.run !== CHECK ||
        !Object.keys(next).every((key) => key === "name" || key === "run")
      ) {
        problems.push(`${at}: the step after setup-bun is not one that runs ${CHECK}`);
      }
    });
  }
  // A setup-bun step the rules above do not read (another owner, another case, a local action) still has its uses line.
  const lines = text.split("\n").filter((line) => SETUP_BUN_USES.test(line)).length;
  if (lines !== read) {
    problems.push(
      `${file}: ${lines} uses ${lines === 1 ? "line names" : "lines name"} setup-bun, but the step rule read ${read} setup-bun ${read === 1 ? "step" : "steps"}`,
    );
  }
  return problems;
}

/** Every line of a file under .github outside the workflows that names setup-bun, which only a workflow step may use. */
function setupBunOutsideWorkflows(file: string, text: string): string[] {
  return text
    .split("\n")
    .flatMap((line, index) => (/setup-bun/i.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []));
}

/** The lines of `text` as the shell reads them: a backslash at a line's end joins the next line, named by the first. */
function logicalLines(text: string): { number: number; line: string }[] {
  const lines: { number: number; line: string }[] = [];
  let pending: { number: number; line: string } | undefined;
  text.split("\n").forEach((physical, index) => {
    const part = pending === undefined ? physical : physical.trimStart();
    const continued = /\\\r?$/.test(part);
    const body = continued ? part.replace(/\s*\\\r?$/, "") : part;
    pending =
      pending === undefined ? { number: index + 1, line: body } : { ...pending, line: `${pending.line} ${body}` };
    if (!continued) {
      lines.push(pending);
      pending = undefined;
    }
  });
  if (pending !== undefined) lines.push(pending);
  return lines;
}

/** Every line of a workflow or action that names, fetches, installs or replaces a Bun build. */
function literalProblems(file: string, text: string): string[] {
  return logicalLines(text).flatMap(({ number, line }) =>
    BUN_VERSION_LITERAL.test(line) ? [`${file}:${number}: ${line.trim()}`] : [],
  );
}

/** Every oven/bun image of an image-bearing file that is not the pinned version fixed by digest. */
function imageProblems(file: string, text: string, pinned: string): string[] {
  const wanted = new RegExp(`^oven/bun:${pinned.replaceAll(".", "\\.")}@sha256:[0-9a-f]{64}$`);
  return [...text.matchAll(BUN_IMAGE)]
    .map((match) => match[0])
    .filter((image) => !wanted.test(image))
    .map((image) => `${file}: ${image} is not oven/bun:${pinned}@sha256:<digest>`);
}

const workflowFiles = readdirSync(path.join(REPOSITORY_ROOT, WORKFLOWS))
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .sort();

describe("package.json pins the Bun version", () => {
  test("packageManager is bun@<major>.<minor>.<patch>", () => {
    expect(pinnedVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("the gate checks the running Bun before anything else", () => {
    const { scripts } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(scripts.gate).toStartWith(`${CHECK} && `);
  });

  test("the lint checks the running Bun before bun lint, which a Bun before 1.5 reads as this script again", () => {
    const { scripts } = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(scripts.lint).toStartWith(`${CHECK} && `);
  });
});

describe("the workflows read the Bun version from package.json", () => {
  const texts = workflowFiles.map((name) => ({
    name,
    text: readFileSync(path.join(REPOSITORY_ROOT, WORKFLOWS, name), "utf8"),
  }));

  test("the workflows hold setup-bun steps, so the rules below cannot pass empty", () => {
    expect(texts.filter(({ text }) => text.includes("oven-sh/setup-bun@")).length).toBeGreaterThan(0);
  });

  test("every setup-bun step reads package.json after a plain checkout and is followed by the version check", () => {
    expect(texts.flatMap(({ name, text }) => setupBunProblems(name, text))).toEqual([]);
  });

  test("no file under .github outside the workflows names setup-bun, so every setup-bun step is one the step rule reads", () => {
    const files = tracked(/^\.github\/(?!workflows\/)/);
    expect(files.length).toBeGreaterThan(0);
    expect(files.flatMap(({ file, text }) => setupBunOutsideWorkflows(file, text))).toEqual([]);
  });

  test("no file under .github names a Bun version, a Bun download, an install script, an npm install of Bun or an oven/bun image", () => {
    const files = tracked(/^\.github\//);
    expect(files.length).toBeGreaterThan(0);
    expect(files.flatMap(({ file, text }) => literalProblems(file, text))).toEqual([]);
  });
});

describe("the images repeat the pinned Bun version", () => {
  /** Every tracked text file that names oven/bun, whatever its name, except this test, whose planted images are wrong on purpose. */
  const self = path
    .relative(REPOSITORY_ROOT, import.meta.path)
    .split(path.sep)
    .join("/");
  const files = execFileSync("git", ["grep", "-l", "-z", "-I", "-e", "oven/bun"], {
    cwd: REPOSITORY_ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file !== "" && file !== self)
    .sort()
    .map((file) => ({ file, text: readFileSync(path.join(REPOSITORY_ROOT, file), "utf8") }));

  test("the RabbitMQ fixture's seed is one of them, so the rule cannot pass empty", () => {
    const compose = files.find(({ file }) => file === "providers/rabbitmq/tests/fixtures/docker/compose.yml");
    expect(compose?.text.match(BUN_IMAGE)?.length).toBeGreaterThan(0);
  });

  test("every oven/bun image of a tracked file is the pinned Bun, fixed by digest", () => {
    const pinned = pinnedVersion();
    expect(files.flatMap(({ file, text }) => imageProblems(file, text, pinned))).toEqual([]);
  });
});

describe("the contributor documents state the pinned Bun version", () => {
  for (const [file, sentence] of [
    ["AGENTS.md", (version: string) => `Bun ${version} and Node.js 24 are required`],
    ["README.md", (version: string) => `You need Bun ${version} and Node.js 24.`],
  ] as const) {
    test(`${file} names it`, () => {
      expect(readFileSync(path.join(REPOSITORY_ROOT, file), "utf8")).toContain(sentence(pinnedVersion()));
    });
  }
});

describe("a planted workflow", () => {
  const good = `name: Planted
on:
  pull_request:
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Checkout code
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Setup Bun
        uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
        with:
          bun-version-file: package.json
      - name: Check the Bun version
        run: ${CHECK}
      - run: bun install --frozen-lockfile
`;
  const SETUP = "planted.yml#check step 2";

  test("that holds every rule has no problem", () => {
    expect(setupBunProblems("planted.yml", good)).toEqual([]);
    expect(literalProblems("planted.yml", good)).toEqual([]);
  });

  test("with a literal version is named, by the step rule and by the literal rule", () => {
    const planted = good.replace("bun-version-file: package.json", 'bun-version: "1.5.0"');
    expect(setupBunProblems("planted.yml", planted)).toEqual([
      `${SETUP}: setup-bun's inputs are {"bun-version":"1.5.0"}, not exactly bun-version-file: package.json`,
    ]);
    expect(literalProblems("planted.yml", planted)).toEqual(['planted.yml:18: bun-version: "1.5.0"']);
  });

  test("with a version beside the file, or a download URL, is named", () => {
    expect(
      setupBunProblems(
        "planted.yml",
        good.replace(
          "bun-version-file: package.json",
          'bun-version-file: package.json\n          bun-version: "1.5.0"',
        ),
      ),
    ).toEqual([
      `${SETUP}: setup-bun's inputs are {"bun-version-file":"package.json","bun-version":"1.5.0"}, not exactly bun-version-file: package.json`,
    ]);
    expect(
      setupBunProblems(
        "planted.yml",
        good.replace("bun-version-file: package.json", "bun-download-url: https://example.test/bun-v1.5.0.zip"),
      ),
    ).toEqual([
      `${SETUP}: setup-bun's inputs are {"bun-download-url":"https://example.test/bun-v1.5.0.zip"}, not exactly bun-version-file: package.json`,
    ]);
    expect(
      setupBunProblems("planted.yml", good.replace("bun-version-file: package.json", "bun-version-file: .bun-version")),
    ).toEqual([
      `${SETUP}: setup-bun's inputs are {"bun-version-file":".bun-version"}, not exactly bun-version-file: package.json`,
    ]);
  });

  test("with setup-bun before the checkout is named", () => {
    const checkout = good.slice(good.indexOf("      - name: Checkout code"), good.indexOf("      - name: Setup Bun"));
    expect(setupBunProblems("planted.yml", good.replace(checkout, "") + checkout)).toEqual([
      "planted.yml#check step 1: no plain checkout of this repository comes before setup-bun, so package.json is not read",
    ]);
  });

  test("with only a checkout elsewhere, of another repository, ref or part, is named", () => {
    for (const input of ["path: studio", "repository: libredb/libredb-studio", "ref: main", "sparse-checkout: sdk"]) {
      expect(
        setupBunProblems(
          "planted.yml",
          good.replace("persist-credentials: false", `persist-credentials: false\n          ${input}`),
        ),
      ).toEqual([`${SETUP}: no plain checkout of this repository comes before setup-bun, so package.json is not read`]);
    }
  });

  test("without the check step, or with it later, conditional or changed, is named", () => {
    const check = `      - name: Check the Bun version\n        run: ${CHECK}\n`;
    const named = [`${SETUP}: the step after setup-bun is not one that runs ${CHECK}`];
    expect(setupBunProblems("planted.yml", good.replace(check, ""))).toEqual(named);
    expect(
      setupBunProblems(
        "planted.yml",
        good.replace(check, "").replace("bun install --frozen-lockfile", `bun install --frozen-lockfile\n${check}`),
      ),
    ).toEqual(named);
    expect(
      setupBunProblems(
        "planted.yml",
        good.replace(`        run: ${CHECK}`, `        if: runner.os == 'Linux'\n        run: ${CHECK}`),
      ),
    ).toEqual(named);
    expect(setupBunProblems("planted.yml", good.replace(`run: ${CHECK}`, `run: ${CHECK} || true`))).toEqual(named);
  });

  test("with a check step that cannot fail the job, by continue-on-error or another shell, is named", () => {
    const named = [`${SETUP}: the step after setup-bun is not one that runs ${CHECK}`];
    for (const key of ["continue-on-error: true", "shell: echo {0}"]) {
      expect({
        key,
        problems: setupBunProblems(
          "planted.yml",
          good.replace(`        run: ${CHECK}`, `        run: ${CHECK}\n        ${key}`),
        ),
      }).toEqual({ key, problems: named });
    }
  });

  test("with continue-on-error on the job that sets up Bun is named", () => {
    expect(
      setupBunProblems(
        "planted.yml",
        good.replace("    timeout-minutes: 5", "    timeout-minutes: 5\n    continue-on-error: true"),
      ),
    ).toEqual(["planted.yml#check: the job sets continue-on-error, so its Bun version check cannot fail it"]);
  });

  test("with setup-bun under another owner, in another case or behind a local action is named by its uses line", () => {
    for (const uses of [
      "xhyrom/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
      "Oven-sh/Setup-Bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0",
      "./.github/actions/setup-bun",
    ]) {
      expect({
        uses,
        problems: setupBunProblems(
          "planted.yml",
          good.replace("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0", uses),
        ),
      }).toEqual({
        uses,
        problems: ["planted.yml: 1 uses line names setup-bun, but the step rule read 0 setup-bun steps"],
      });
    }
  });

  test("that installs or replaces Bun by a package manager, bun itself, a download, an install script or an image is named", () => {
    for (const line of [
      "npm install -g bun",
      "npm i -g bun@1.5.0",
      "npm add --global bun",
      "npm exec --yes bun -- --version",
      "npm install --global oven-sh/bun",
      "npm -g install bun",
      "npm --global i bun",
      "NPM Install -G Bun",
      "npx --yes bun --version",
      "npx --yes bun@latest --version",
      "pnpm add -g bun",
      "yarn global add bun",
      "brew install bun",
      "brew install oven-sh/bun/bun",
      "scoop install bun",
      "choco install bun",
      "winget install --id Oven-sh.Bun",
      "mise use -g bun@latest",
      "asdf install bun latest",
      "bun upgrade",
      "bun upgrade --canary",
      "bunx bun@canary --version",
      "bun add -g bun",
      "bun install -g bun@latest",
      "curl -fsSL https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip -o bun.zip",
      "curl -fsSLO https://github.com/oven-sh/bun/releases/latest/download/bun-linux-x64.zip",
      "curl -fsSLO https://github.com/oven-sh/bun/releases/download/canary/bun-linux-x64.zip",
      "gh release download --repo oven-sh/bun --pattern 'bun-linux-x64.zip'",
      "bun-download-url: https://example.test/bun.zip",
      "curl -fsSL https://bun.sh/install | bash",
      "curl -fsSL https://bun.com/install | bash",
      'powershell -c "irm bun.com/install.ps1 | iex"',
      "container: oven/bun:1.5.0",
      "image: docker.io/oven/bun@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8",
    ]) {
      expect({ line, problems: literalProblems("planted.yml", `      - run: ${line}\n`) }).toEqual({
        line,
        problems: [`planted.yml:1: - run: ${line}`],
      });
    }
  });
});

describe("a planted command across lines", () => {
  test("joined at a backslash, as the shell reads it, is named at its first line", () => {
    expect(literalProblems("planted.yml", "      - run: |\n          npm install -g \\\n            bun\n")).toEqual([
      "planted.yml:2: npm install -g bun",
    ]);
  });
});

describe("a planted file under .github outside the workflows", () => {
  test("that names setup-bun in any case, as a composite action would, is named", () => {
    const action =
      "runs:\n  using: composite\n  steps:\n    - uses: Oven-sh/Setup-Bun@0c5077e51419868618aeaa5fe8019c62421857d6\n";
    expect(setupBunOutsideWorkflows(".github/actions/bun/action.yml", action)).toEqual([
      ".github/actions/bun/action.yml:4: - uses: Oven-sh/Setup-Bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    ]);
  });
});

describe("a planted image", () => {
  const digest = "sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8";

  test("of the pinned version, fixed by digest, has no problem", () => {
    expect(imageProblems("compose.yml", `    image: &seed oven/bun:1.5.0@${digest}\n`, "1.5.0")).toEqual([]);
  });

  test("of another version, with no digest, with no tag or as a FROM line in any form is named", () => {
    for (const [text, image] of [
      [`image: oven/bun:1.4.5@${digest}`, `oven/bun:1.4.5@${digest}`],
      ["image: oven/bun:1.5.0", "oven/bun:1.5.0"],
      ["image: oven/bun", "oven/bun"],
      ["image: oven/bun:1.5.0-alpine", "oven/bun:1.5.0-alpine"],
      [`FROM oven/bun:1.5.0-alpine@${digest} AS deps`, `oven/bun:1.5.0-alpine@${digest}`],
      ["from --platform=linux/amd64 oven/bun:latest", "oven/bun:latest"],
      ["FROM docker.io/oven/bun:1.5.1 AS seed", "oven/bun:1.5.1"],
    ] as const) {
      expect(imageProblems("Dockerfile", `${text}\n`, "1.5.0")).toEqual([
        `Dockerfile: ${image} is not oven/bun:1.5.0@sha256:<digest>`,
      ]);
    }
  });
});
