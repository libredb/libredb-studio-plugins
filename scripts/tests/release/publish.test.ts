/**
 * The release script (scripts/release/publish.ts) over a repository planted in a temporary directory: the registry
 * check, the build, the published directory, npm's pack check and the guards, and the dry run, which runs everything
 * but the publish. The registry and the publish are injected; the build runs the planted package's build.mjs under
 * node, and the pack check runs npm's own `npm pack --dry-run --json`, offline.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  main,
  type Npm,
  npmOfVersion,
  packReportAnswer,
  parseReleaseArguments,
  type Registry,
  registryAnswer,
  release,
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

/** A planted provider package `providers/<name>`, native or not, whose build may fail. */
function plantProvider(root: string, name: string, options: { native: boolean; fail?: boolean }): void {
  const directory = path.join(root, "providers", name);
  write(
    path.join(directory, "package.json"),
    `${JSON.stringify({
      name: `@libredb/provider-${name}`,
      version: "0.1.0",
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
  write(path.join(directory, "libredb-provider.json"), `${JSON.stringify({ runtime })}\n`);
  write(path.join(directory, "build.mjs"), buildScript(options));
}

/** A planted repository: its root package.json naming the repository's url, its licence, and the given providers. */
function plantRepository(providers: Record<string, { native: boolean; fail?: boolean }>): string {
  const root = temporary();
  write(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "planted", private: true, repository: { type: "git", url: REPOSITORY_URL } })}\n`,
  );
  write(path.join(root, "LICENSE"), "MIT License\n");
  for (const [name, options] of Object.entries(providers)) plantProvider(root, name, options);
  return root;
}

/** A registry that holds exactly `published`, as `name@version`, whatever npm the release reads. */
function registry(published: readonly string[]): () => Registry {
  return () => ({ isPublished: (name, version) => published.includes(`${name}@${version}`) });
}

interface Run {
  lines: string[];
  published: string[];
}

async function run(
  root: string,
  options: { dryRun: boolean; published?: readonly string[]; changesetsOutput?: string },
): Promise<Run> {
  const lines: string[] = [];
  const published: string[] = [];
  await release({
    root,
    dryRun: options.dryRun,
    registry: registry(options.published ?? []),
    publish: (directory) => {
      published.push(JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")).name);
    },
    log: (line) => lines.push(line),
    changesetsOutput: options.changesetsOutput,
  });
  return { lines, published };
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

/**
 * `npm pack <directory> --dry-run --json` of one package as each major answers it, recorded: npm 11.19.1 answers an
 * array of one report, npm 12.2.3 an object keyed by the package's name.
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
    ];
    for (const [npm, stdout, check] of cases) {
      expect(() => packReportAnswer(npm, "/staged", "@scope/probe-a", stdout)).toThrow(
        `npm ${npm.version} answered npm pack --dry-run of /staged with an answer that fails ${check}: ${JSON.stringify(stdout.trim())}`,
      );
    }
  });
});

describe("a refused answer", () => {
  test("a long answer is cut to its first 2000 characters in the refusal, which still names the failed check past the cut", () => {
    const long = JSON.stringify([{ ...PACK_REPORT, padding: "x".repeat(3000), files: null }]);
    const view = `"${"9".repeat(3000)}"`;

    expect(() => packReportAnswer(NPM_11, "/staged", "@scope/probe-a", long)).toThrow(
      `npm 11.19.1 answered npm pack --dry-run of /staged with an answer that fails the files check (files is not a list of paths with their sizes): ${JSON.stringify(long.slice(0, 2000))} (the first 2000 of ${long.length} characters)`,
    );
    expect(() => registryAnswer(NPM_11, "a", "0.1.0", { exitCode: 0, stdout: view, stderr: "" })).toThrow(
      `npm 11.19.1 answered npm view a@0.1.0 with ${JSON.stringify(view.slice(0, 2000))} (the first 2000 of ${view.length} characters)`,
    );
  });
});

describe("the release", () => {
  test("a dry run builds, packs and guards every package the registry does not hold, prints each file list and size, and publishes nothing", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: true } });

    const { lines, published } = await run(root, { dryRun: true });

    expect(published).toEqual([]);
    expect(lines.filter((line) => line.startsWith("New tag:"))).toEqual([]);
    expect(lines).toContain("dry run: @libredb/provider-alpha@0.1.0 would be published");
    expect(lines).toContain("dry run: @libredb/provider-beta@0.1.0 would be published");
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
  });

  test("a dry run with all prepares, packs and guards every package, the registry's versions too, and publishes nothing", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: true } });
    const lines: string[] = [];
    const published: string[] = [];

    await release({
      root,
      dryRun: true,
      all: true,
      registry: registry(["@libredb/provider-alpha@0.1.0", "@libredb/provider-beta@0.1.0"]),
      publish: (directory) => {
        published.push(directory);
      },
      log: (line) => lines.push(line),
    });

    expect(published).toEqual([]);
    expect(lines.filter((line) => line.startsWith("skip "))).toEqual([]);
    expect(lines.find((line) => line.startsWith("@libredb/provider-alpha@0.1.0: "))).toMatch(/: 6 files, /);
    expect(lines.find((line) => line.startsWith("@libredb/provider-beta@0.1.0: "))).toMatch(/: 6 files, /);
    expect(lines).toContain("dry run: @libredb/provider-alpha@0.1.0 is on the registry, so it would not be published");
    expect(lines).toContain("dry run: @libredb/provider-beta@0.1.0 is on the registry, so it would not be published");
  });

  test("a dry run with all refuses a package the registry holds whose published directory cannot be written", async () => {
    const root = plantRepository({ alpha: { native: false, fail: true } });

    await expect(
      release({
        root,
        dryRun: true,
        all: true,
        registry: registry(["@libredb/provider-alpha@0.1.0"]),
        publish: () => {},
        log: () => {},
      }),
    ).rejects.toThrow("the build of providers/alpha failed (exit 3)");
  });

  test("all is refused without the dry run", async () => {
    const root = plantRepository({ alpha: { native: false } });

    await expect(
      release({ root, dryRun: false, all: true, registry: registry([]), publish: () => {}, log: () => {} }),
    ).rejects.toThrow("all is only a dry run's option");
  });

  test("a package the registry already holds at its version is skipped, by name", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });

    const { lines, published } = await run(root, { dryRun: false, published: ["@libredb/provider-alpha@0.1.0"] });

    expect(lines).toContain("skip @libredb/provider-alpha@0.1.0: the registry holds it");
    expect(published).toEqual(["@libredb/provider-beta"]);
  });

  test("a publish prints New tag for each package and writes the git-tag event the changesets action reads", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: true } });
    const changesetsOutput = path.join(temporary(), "changesets.ndjson");

    const { lines, published } = await run(root, { dryRun: false, changesetsOutput });

    expect(published).toEqual(["@libredb/provider-alpha", "@libredb/provider-beta"]);
    expect(lines.filter((line) => line.startsWith("New tag:"))).toEqual([
      "New tag: @libredb/provider-alpha@0.1.0",
      "New tag: @libredb/provider-beta@0.1.0",
    ]);
    expect(
      readFileSync(changesetsOutput, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { type: "git-tag", tag: "@libredb/provider-alpha@0.1.0", packageName: "@libredb/provider-alpha" },
      { type: "git-tag", tag: "@libredb/provider-beta@0.1.0", packageName: "@libredb/provider-beta" },
    ]);
  });

  test("a failing build stops the release before any package is published, naming the package", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false, fail: true } });
    const published: string[] = [];

    await expect(
      release({
        root,
        dryRun: false,
        registry: registry([]),
        publish: (directory) => {
          published.push(directory);
        },
        log: () => {},
      }),
    ).rejects.toThrow("the build of providers/beta failed (exit 3)");
    expect(published).toEqual([]);
  });

  test("a failing publish names the package, its version and its prepared directory", async () => {
    const root = plantRepository({ alpha: { native: false }, beta: { native: false } });
    const published: string[] = [];
    let betaDirectory = "";

    const failure = release({
      root,
      dryRun: false,
      registry: registry([]),
      publish: (directory) => {
        if (directory.includes("providers__beta")) {
          betaDirectory = directory;
          throw new Error("npm publish failed (exit 1)");
        }
        published.push(directory);
      },
      log: () => {},
    });

    const refusal = await failure.then(
      () => null,
      (error: unknown) => error,
    );
    // The directory is the platform's own path, so the sentence is matched against the one publish was given.
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(
      `the publish of @libredb/provider-beta@0.1.0 from ${betaDirectory} failed: npm publish failed (exit 1)`,
    );
    expect(path.isAbsolute(betaDirectory)).toBe(true);
    expect(path.basename(betaDirectory)).toBe("package");
    expect(path.basename(path.dirname(betaDirectory))).toBe("providers__beta");
    expect(published).toHaveLength(1);
  });

  test("nothing to publish is said in one line", async () => {
    const root = plantRepository({ alpha: { native: false } });

    const { lines, published } = await run(root, { dryRun: false, published: ["@libredb/provider-alpha@0.1.0"] });

    expect(published).toEqual([]);
    expect(lines.at(-1)).toBe("release: every package's version is on the registry; nothing to publish");
  });
});

describe("the credentials", () => {
  test("a package's build never sees the npm token, the GitHub token or the OIDC request variables; only the publish does", async () => {
    const root = plantRepository({ alpha: { native: false } });
    const saved = Object.fromEntries(CREDENTIAL_NAMES.map((key) => [key, process.env[key]]));
    const planted = Object.fromEntries(CREDENTIAL_NAMES.map((key) => [key, `planted-${key}`]));
    Object.assign(process.env, planted);
    const seen: string[] = [];
    const given: unknown[] = [];
    try {
      await release({
        root,
        dryRun: false,
        registry: registry([]),
        publish: (directory, credentials) => {
          seen.push(readFileSync(path.join(directory, "dist", "secrets.txt"), "utf8"));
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
    expect(given).toEqual([planted]);
  });
});

/**
 * The fake npm's own code, run by the Bun that runs this test. Each call appends its subcommand and, for each
 * credential, the value it sees or `absent` to the log its first argument names. It answers `npm --version` as npm 11,
 * `npm view` with an E404, so every package is released, and `npm pack <directory> --dry-run --json` with npm 11's
 * report of every file under the directory; `npm publish` succeeds without leaving the machine, and any other call is
 * refused.
 */
const FAKE_NPM = `import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
const [log, command, ...rest] = process.argv.slice(2);
const names = ${JSON.stringify(CREDENTIAL_NAMES)};
appendFileSync(log, \`\${command} \${names.map((key) => \`\${key}=\${process.env[key] ?? "absent"}\`).join(" ")}\\n\`);
if (command === "--version") {
  console.log("11.19.1");
} else if (command === "view") {
  console.log(JSON.stringify({ error: { code: "E404" } }));
  process.exit(1);
} else if (command === "pack") {
  const directory = rest[0];
  const files = [];
  const walk = (relative) => {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : \`\${relative}/\${entry.name}\`;
      if (entry.isDirectory()) walk(child);
      else files.push({ path: child, size: statSync(path.join(directory, child)).size });
    }
  };
  walk("");
  const size = files.reduce((total, file) => total + file.size, 0);
  const { name } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  console.log(JSON.stringify([{ name, size, unpackedSize: size, files }]));
} else if (command !== "publish") {
  console.error(\`the fake npm has no \${command}\`);
  process.exit(2);
}
`;

/**
 * A fake `npm` in its own directory, for the front of PATH, writing each call to `log` (see `FAKE_NPM`). On Windows
 * the command `npm` resolves through PATHEXT, so the shim is `npm.cmd`; elsewhere it is an executable `npm` script.
 * Both run the fake's code with the Bun that runs this test, so no real npm and no node are needed.
 */
function plantFakeNpm(log: string): string {
  const bin = temporary();
  const script = path.join(bin, "fake-npm.mjs");
  write(script, FAKE_NPM);
  if (process.platform === "win32") {
    write(path.join(bin, "npm.cmd"), `@"${process.execPath}" "${script}" "${log}" %*\r\n`);
  } else {
    write(
      path.join(bin, "npm"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(log)} "$@"\n`,
    );
    chmodSync(path.join(bin, "npm"), 0o755);
  }
  return bin;
}

describe("the credentials of the npm calls", () => {
  test("no npm call but npm publish sees the npm token, the GitHub token or the OIDC request variables", async () => {
    const root = plantRepository({ alpha: { native: false } });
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
    expect(calls).toEqual([`--version ${absent}`, `view ${absent}`, `pack ${absent}`, `publish ${given}`]);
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
