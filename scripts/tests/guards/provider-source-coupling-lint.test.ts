/**
 * The provider source coupling lint of .oxlintrc.json, and the test rules and rule names of that configuration.
 *
 * `bun lint` refuses, in a provider package's source (`providers/<name>/src/`) and in the SDK's (`sdk/src/`), a read
 * of `process.env`, a call of `process.cwd()`, any reference to `globalThis` or `global` (a type-only
 * `typeof globalThis` included), any use of `console`, the global `fetch` and a reference to an HTTP module's global
 * agent, with no exception list. The lint script does not pass `--no-inline-config`, so an inline disable comment
 * lifts a rule, and a disable comment naming a coupling rule in that source is refused by
 * scripts/tests/guards/no-lifted-source-rules.test.ts instead. Each case plants a violation in a throwaway root that
 * carries the repository's own .oxlintrc.json, tsconfig.json and bunfig.toml (whose `[lint]` table `bun lint` reads
 * over .oxlintrc.json), and asserts the rule reports it. The planted lines are copied from providers as
 * libredb-studio held them before their packages, each with its origin named, so the lint is proven against the
 * coupling providers had, not an invented one. In that source a floating promise, a promise in a condition and an
 * await of a value that is not a promise are refused as well, read with the types. Everywhere, a non-null assertion
 * given a fallback is refused; in tests, a focused test and an assertion that asserts nothing are; and the
 * configuration names no rule `bun lint` does not know.
 *
 * `bun lint --type-aware` runs once over every planted file in `beforeAll`, under the Bun that runs this file, which
 * fails unless the run exits 1, and each case reads its file's diagnostics from that run.
 * Ported from libredb-studio's tests/unit/provider-source-coupling-lint.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { plantedRoot, REPOSITORY_ROOT, removePlantedRoot, runBun } from "../helpers/planted-root";

const COUPLING_RULES = new Set(["no-restricted-properties", "no-restricted-globals", "no-restricted-imports"]);

function manifest(directory: string): string {
  return `${JSON.stringify({ name: `@libredb/${directory}`, private: true, type: "module" }, null, 2)}\n`;
}

const P = "providers/planted/src";

// From libredb-studio's src/lib/db/providers/sql/postgres.ts, PostgresProvider.expireTransaction.
const POSTGRES_WARN = 'console.warn("[Postgres] Transaction timed out, auto-rolling back");';

// Written for the test: each line breaks one of the three promise rules the lint holds in provider and SDK source.
const PROMISES = [
  "export async function load(): Promise<number> {",
  "  return 1;",
  "}",
  "export function floating(): void {",
  "  load();",
  "}",
  "export function condition(): number {",
  "  if (load()) return 1;",
  "  return 0;",
  "}",
  "export async function notThenable(): Promise<number> {",
  "  return await 1;",
  "}",
  "",
].join("\n");

const PLANTED: Record<string, string> = {
  "providers/planted/package.json": manifest("provider-planted"),
  [`${P}/environment.ts`]: [
    "// From the legacy Oracle provider's constructor, before its package dropped Thick mode.",
    "export function oracleLibDir(): string | undefined {",
    "  const libDir = process.env.ORACLE_CLIENT_LIB_DIR;",
    "  return libDir;",
    "}",
    "// From libredb-studio's src/lib/db/providers/platform/acmeplatform/connection-options.ts, flag.",
    "export function flag(name: string): string | undefined {",
    "  const value = process.env[name]?.trim().toLowerCase();",
    "  return value;",
    "}",
    "// From SQLite's worker module, workerEnvironment.",
    "export function workerEnvironment(): Record<string, string | undefined> {",
    "  const parent = process.env;",
    "  return { ...parent };",
    "}",
    "// From the legacy BigQuery provider's credential-policy.ts, bigQueryCredentialIo, before its package read the env.",
    "export function bigQueryCredentialIo(): { env: Record<string, string | undefined> } {",
    "  return {",
    "    env: process.env,",
    "  };",
    "}",
    "// The destructured form, written for the test.",
    "export function destructured(): Record<string, string | undefined> {",
    "  const { env } = process;",
    "  return env;",
    "}",
    "",
  ].join("\n"),
  [`${P}/working-directory.ts`]: [
    "// No provider calls process.cwd() today, so these lines are written for the test.",
    "export function base(): string {",
    "  const base = process.cwd();",
    "  return base;",
    "}",
    "export function destructured(): string {",
    "  const { cwd } = process;",
    "  return cwd();",
    "}",
    "",
  ].join("\n"),
  [`${P}/global-state.ts`]: [
    "// A process-global map holder of the shape a provider's pacing lanes took, written for the test.",
    'const LANES_KEY = Symbol.for("libredb-studio.acme-agent-lanes");',
    "type Lane = { readonly next: number };",
    "type LanesHolder = { [LANES_KEY]?: Map<string, Lane> };",
    "export function processLanes(): Map<string, Lane> {",
    "  const holder = globalThis as LanesHolder;",
    "  holder[LANES_KEY] ??= new Map();",
    "  return holder[LANES_KEY];",
    "}",
    "// From providers/spark/src/heartbeat.ts, the SparkHeartbeat constructor.",
    "export class Heartbeat {",
    "  constructor(",
    '    private readonly timers: Pick<typeof globalThis, "setInterval" | "clearInterval"> = globalThis,',
    "  ) {}",
    "  stop(handle: ReturnType<typeof setInterval>): void {",
    "    this.timers.clearInterval(handle);",
    "  }",
    "}",
    "// Written for the test.",
    "export function plant(): void {",
    "  (global as unknown as { planted: number }).planted = 1;",
    "}",
    "",
  ].join("\n"),
  [`${P}/global-type.ts`]: 'export type Timers = Pick<typeof globalThis, "setInterval" | "clearInterval">;\n',
  [`${P}/console.ts`]: [
    "export function expireTransaction(): void {",
    `  ${POSTGRES_WARN}`,
    "}",
    "// From libredb-studio's src/lib/db/providers/sql/mssql.ts, MSSQLProvider.connect.",
    "export function poolError(error: unknown): void {",
    '  console.error("[MSSQL] Pool error:", error);',
    "}",
    "// The destructured form, written for the test.",
    "export function destructured(): void {",
    "  const { warn } = console;",
    '  warn("planted");',
    "}",
    "",
  ].join("\n"),
  [`${P}/module-imports.ts`]: [
    'import { env } from "node:process";',
    'import { warn } from "node:console";',
    "export function report(): void {",
    "  warn(env.PLANTED);",
    "}",
    "",
  ].join("\n"),
  [`${P}/network.ts`]: [
    "// Written for the test: no provider package dials with fetch or a global agent today.",
    'import { globalAgent } from "node:https";',
    'import * as http from "node:http";',
    "export async function probe(url: string): Promise<number> {",
    "  const response = await fetch(url);",
    "  return response.status;",
    "}",
    "export function agents(): unknown[] {",
    "  const { globalAgent: plain } = http;",
    "  return [globalAgent, http.globalAgent, plain];",
    "}",
    "",
  ].join("\n"),
  [`${P}/fetch-member.ts`]: [
    "// A client's own fetch member, as Kafka's broker client has one (providers/kafka/src/client.ts).",
    "export interface Client {",
    "  fetch(topic: string): Promise<number>;",
    "}",
    "export const client: Client = { fetch: async (topic) => topic.length };",
    "export async function read(target: Client): Promise<number> {",
    '  return target.fetch("planted");',
    "}",
    "",
  ].join("\n"),
  [`${P}/inline-disable.ts`]: [
    "export function expireTransaction(): void {",
    "  // eslint-disable-next-line no-restricted-globals",
    `  ${POSTGRES_WARN}`,
    "}",
    "",
  ].join("\n"),
  [`${P}/promises.ts`]: PROMISES,
  "sdk/package.json": manifest("provider-sdk"),
  "sdk/src/console.ts": `export function expireTransaction(): void {\n  ${POSTGRES_WARN}\n}\n`,
  "sdk/src/promises.ts": PROMISES,
  "providers/planted/tests/environment.test.ts": "console.log(process.env.PLANTED);\n",
  // Written for the test: no test file is focused today, and metadata-read.test.ts of Weaviate held the bare expect.
  "providers/planted/tests/focus.test.ts": [
    'import { expect, test } from "bun:test";',
    'test.only("a focused test", () => {',
    "  expect(1).toBe(1);",
    "});",
    'test["only"]("a test focused by an index", () => {',
    "  expect(1).toBe(1);",
    "});",
    'test("an async assertion that is not awaited", () => {',
    "  expect(Promise.resolve(1)).resolves.toBe(1);",
    "});",
    'test("an expect with no matcher", () => {',
    "  expect(1);",
    "});",
    "",
  ].join("\n"),
  "tooling/src/console.ts": `export function expireTransaction(): void {\n  ${POSTGRES_WARN}\n}\n`,
  "tooling/src/promises.ts": PROMISES,
  // Written for the test: no file asserts a value non-null and then gives it a fallback today.
  "tooling/src/nullish.ts": [
    "export function pick(o: { a?: number }, b: number): number {",
    "  return o.a! ?? b;",
    "}",
    "",
  ].join("\n"),
};

/**
 * Every provider package the repository has gets a probe of its own in the mirror, so a config entry that exempts one
 * real package fails here by name.
 */
const REPOSITORY_PROVIDER_PACKAGES: string[] = providerPackageDirectories(REPOSITORY_ROOT);

const PROBES: Record<string, string> = {};
for (const directory of REPOSITORY_PROVIDER_PACKAGES) {
  PROBES[`${directory}/package.json`] = manifest(`provider-${directory.slice("providers/".length)}`);
  PROBES[`${directory}/src/coupling-probe.ts`] = `export function expireTransaction(): void {\n  ${POSTGRES_WARN}\n}\n`;
}

/** One `bun lint` diagnostic, as `--format json` writes it. */
interface Diagnostic {
  readonly code: string;
  readonly severity: string;
  readonly message: string;
  readonly help?: string;
  readonly filename: string;
  readonly labels: readonly { readonly span: { readonly line: number } }[];
}

/** One diagnostic, read: the rule's name without its plugin, and the 1-based line of its first label. */
interface LintMessage {
  readonly ruleId: string;
  readonly severity: string;
  readonly line: number;
  readonly text: string;
}

let made: string;
let diagnostics: Diagnostic[];
/** The run's stdout and stderr together, where `bun lint` warns about the configuration. */
let output: string;

beforeAll(() => {
  made = plantedRoot({
    // bunfig.toml, because `bun lint` reads its `[lint]` table over .oxlintrc.json.
    copy: [".oxlintrc.json", "tsconfig.json", "bunfig.toml"],
    workspaces: true,
    files: { ...PLANTED, ...PROBES },
    linkNodeModules: true,
  });
  // With --type-aware, as the lint script runs it, so the promise rules read the planted files' types.
  const run = runBun(made, ["lint", "--no-script", "--type-aware", "--format", "json", "providers", "sdk", "tooling"], {
    timeoutMs: 90_000,
  });
  output = run.output;
  // 1 is lint errors and nothing else; 2 is a configuration bun lint refuses, such as a rule it does not support.
  if (run.exitCode !== 1) throw new Error(`the planted lint exited ${run.exitCode}, not 1:\n${output}`);
  diagnostics = (JSON.parse(run.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
}, 120_000);

afterAll(() => {
  removePlantedRoot(made);
});

/** `eslint(no-restricted-globals)` read as `no-restricted-globals`, and `bun:test(valid-expect)` as `valid-expect`. */
function ruleOf(code: string): string {
  const match = /^[\w:-]+\(([^)]+)\)$/.exec(code);
  if (match === null) throw new Error(`a bun lint diagnostic code of an unknown shape: ${code}`);
  return match[1];
}

/** The file's diagnostics, in line order; a file the lint was not given throws, so a missed file cannot read as clean. */
function messagesOf(relative: string): LintMessage[] {
  const suffix = path.join(...relative.split("/"));
  if (!(relative in PLANTED) && !(relative in PROBES)) throw new Error(`${relative} is not a planted file`);
  return diagnostics
    .filter((diagnostic) => path.normalize(diagnostic.filename).endsWith(suffix))
    .map((diagnostic) => ({
      ruleId: ruleOf(diagnostic.code),
      severity: diagnostic.severity,
      line: diagnostic.labels[0].span.line,
      text: `${diagnostic.message} ${diagnostic.help ?? ""}`,
    }))
    .sort((a, b) => a.line - b.line);
}

/**
 * The rules a `bun lint` run says it does not know, sorted: an unknown rule that is off is named in an
 * `Unknown rule "<name>"` warning, and one that is on in an `<n> rule(s) in <file> is/are not supported: <names>` error.
 */
function unknownRules(text: string): string[] {
  const off = [...text.matchAll(/Unknown rule "([^"]+)"/g)].map((match) => match[1]);
  const on = [...text.matchAll(/^error: \d+ rules? in \S+ (?:is|are) not supported: (.+)$/gm)].flatMap((match) =>
    match[1].split(", "),
  );
  return [...off, ...on].sort();
}

/** The file's errors, as `[ruleId, line]` pairs. */
function errors(relative: string): [string, number][] {
  return messagesOf(relative)
    .filter((message) => message.severity === "error")
    .map((message) => [message.ruleId, message.line]);
}

/** The file's coupling-rule messages, of any severity. */
function couplingMessages(relative: string): LintMessage[] {
  return messagesOf(relative).filter((message) => COUPLING_RULES.has(message.ruleId));
}

/** The 1-based line of the planted file that holds `text`, computed so a reordering cannot drift. */
function lineOf(relative: string, text: string): number {
  const lines = PLANTED[relative].split("\n");
  const index = lines.findIndex((line) => line.includes(text));
  if (index === -1 || lines.findIndex((line, at) => at > index && line.includes(text)) !== -1) {
    throw new Error(`expected exactly one line holding ${text} in ${relative}`);
  }
  return index + 1;
}

describe("the provider source coupling lint", () => {
  test("process.env is refused in provider source, in each form a provider reads it today", () => {
    const file = `${P}/environment.ts`;
    expect(errors(file)).toEqual([
      ["no-restricted-properties", lineOf(file, "const libDir = process.env.ORACLE_CLIENT_LIB_DIR;")],
      ["no-restricted-properties", lineOf(file, "const value = process.env[name]")],
      ["no-restricted-properties", lineOf(file, "const parent = process.env;")],
      ["no-restricted-properties", lineOf(file, "env: process.env,")],
      ["no-restricted-properties", lineOf(file, "const { env } = process;")],
    ]);
  });

  test("process.cwd() is refused in provider source", () => {
    const file = `${P}/working-directory.ts`;
    expect(errors(file)).toEqual([
      ["no-restricted-properties", lineOf(file, "const base = process.cwd();")],
      ["no-restricted-properties", lineOf(file, "const { cwd } = process;")],
    ]);
  });

  test("a reference to globalThis or global is refused, the write through an alias a provider makes today included", () => {
    const file = `${P}/global-state.ts`;
    expect(errors(file)).toEqual([
      ["no-restricted-globals", lineOf(file, "const holder = globalThis as LanesHolder;")],
      // The line names globalThis twice, in its type and as its value, and each is refused.
      ["no-restricted-globals", lineOf(file, "= globalThis,")],
      ["no-restricted-globals", lineOf(file, "= globalThis,")],
      ["no-restricted-globals", lineOf(file, "(global as unknown")],
    ]);
  });

  test("a type-only reference to globalThis is refused as well", () => {
    // ESLint's scope analysis let `typeof globalThis` in a type pass; this rule refuses it, which is stricter.
    expect(errors(`${P}/global-type.ts`)).toEqual([["no-restricted-globals", 1]]);
  });

  test("console is refused in provider source, destructured or not", () => {
    const file = `${P}/console.ts`;
    expect(errors(file)).toEqual([
      ["no-restricted-globals", lineOf(file, POSTGRES_WARN)],
      ["no-restricted-globals", lineOf(file, 'console.error("[MSSQL] Pool error:", error);')],
      ["no-restricted-globals", lineOf(file, "const { warn } = console;")],
    ]);
  });

  test("process and console imported as modules are refused", () => {
    const file = `${P}/module-imports.ts`;
    expect(errors(file)).toEqual([
      ["no-restricted-imports", lineOf(file, 'import { env } from "node:process";')],
      ["no-restricted-imports", lineOf(file, 'import { warn } from "node:console";')],
    ]);
  });

  test("the global fetch and an HTTP module's global agent are refused, imported, read or destructured", () => {
    const file = `${P}/network.ts`;
    expect(errors(file)).toEqual([
      ["no-restricted-imports", lineOf(file, 'import { globalAgent } from "node:https";')],
      // A namespace import reaches the global agent as a member, so it is refused as well: import the names used.
      ["no-restricted-imports", lineOf(file, 'import * as http from "node:http";')],
      ["no-restricted-globals", lineOf(file, "const response = await fetch(url);")],
      ["no-restricted-properties", lineOf(file, "const { globalAgent: plain } = http;")],
      ["no-restricted-properties", lineOf(file, "return [globalAgent, http.globalAgent, plain];")],
    ]);
  });

  test("a member named fetch on a provider's own object is not refused", () => {
    expect(errors(`${P}/fetch-member.ts`)).toEqual([]);
  });

  test("an inline disable comment lifts a coupling rule, which is why no-lifted-source-rules refuses one", () => {
    // ESLint's noInlineConfig made the comment inert; `bun lint --no-inline-config` would, and the lint script does not
    // pass it. When this starts failing, the lint ignores the comment, and the guard in
    // scripts/tests/guards/no-lifted-source-rules.test.ts can say so.
    expect(errors(`${P}/inline-disable.ts`)).toEqual([]);
  });

  test("every provider package in the repository is covered", () => {
    for (const directory of REPOSITORY_PROVIDER_PACKAGES) {
      expect({ directory, errors: errors(`${directory}/src/coupling-probe.ts`) }).toEqual({
        directory,
        errors: [["no-restricted-globals", 2]],
      });
    }
  });

  test("the SDK's source is covered", () => {
    expect(errors("sdk/src/console.ts")).toEqual([["no-restricted-globals", 2]]);
  });

  test("a package's tests and a source directory outside sdk/ and providers/ are not covered", () => {
    expect({
      tests: couplingMessages("providers/planted/tests/environment.test.ts"),
      outside: couplingMessages("tooling/src/console.ts"),
    }).toEqual({ tests: [], outside: [] });
  });

  test("each coupling error names where its reason is written", () => {
    const coupling = Object.keys({ ...PLANTED, ...PROBES }).flatMap((file) =>
      couplingMessages(file).filter((message) => message.severity === "error"),
    );
    expect(coupling.length).toBeGreaterThan(0);
    for (const message of coupling) {
      expect(message.text).toContain(
        'https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint"',
      );
    }
  });

  test("a focused test and an assertion that asserts nothing are refused in a package's tests", () => {
    const file = "providers/planted/tests/focus.test.ts";
    const lines = PLANTED[file].split("\n");
    const at = (text: string): number => lines.findIndex((line) => line.includes(text)) + 1;
    expect(errors(file)).toEqual([
      ["no-focused-tests", at("test.only(")],
      ["no-focused-tests", at('test["only"](')],
      ["valid-expect", at(".resolves.toBe(1);")],
      ["valid-expect", at("  expect(1);")],
    ]);
  });

  test("the promise rules are refused in provider and SDK source, read with the types", () => {
    const lines = PROMISES.split("\n");
    const at = (text: string): number => lines.findIndex((line) => line.includes(text)) + 1;
    const refused: [string, number][] = [
      ["no-floating-promises", at("  load();")],
      ["no-misused-promises", at("if (load())")],
      ["await-thenable", at("await 1;")],
    ];
    expect({
      provider: errors(`${P}/promises.ts`),
      sdk: errors("sdk/src/promises.ts"),
      outside: errors("tooling/src/promises.ts"),
    }).toEqual({ provider: refused, sdk: refused, outside: [] });
  });

  test("a non-null assertion given a fallback is refused", () => {
    expect(errors("tooling/src/nullish.ts")).toEqual([["no-non-null-asserted-nullish-coalescing", 2]]);
  });

  test("the configuration names no rule bun lint does not know", () => {
    // `bun lint` warns about an unknown rule that is off and goes on, so a rule it drops or renames would hold nothing
    // in silence; an unknown rule that is on fails the run with exit 2 and an error of another wording. The second root
    // names one of each and proves both wordings are the ones read here, so this case cannot pass by a reworded one.
    const unknown = plantedRoot({
      copy: [],
      workspaces: false,
      files: {
        ".oxlintrc.json": `${JSON.stringify({
          rules: { "typescript/no-such-planted-rule": "off", "typescript/no-such-planted-error-rule": "error" },
        })}\n`,
        "src/a.ts": "export const a = 1;\n",
      },
      linkNodeModules: false,
    });
    try {
      const run = runBun(unknown, ["lint", "--no-script", "src"], { timeoutMs: 30_000 });
      expect({ exitCode: run.exitCode, unknown: unknownRules(run.output) }).toEqual({
        exitCode: 2,
        unknown: ["typescript/no-such-planted-error-rule", "typescript/no-such-planted-rule"],
      });
    } finally {
      removePlantedRoot(unknown);
    }
    expect(unknownRules(output)).toEqual([]);
  });

  test("the lint script checks the running Bun, then lints the whole tree, types and unused disable comments included", () => {
    // On a Bun before 1.5, `bun lint` is not a built-in and runs this `lint` script again, without end, so the version
    // check comes first and stops the chain with a sentence (scripts/check-bun-version.ts).
    const scripts = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")).scripts;
    expect(String(scripts.lint).split(" && ")).toEqual([
      "bun scripts/check-bun-version.ts",
      "bun lint --no-script --type-aware --report-unused-disable-directives-severity=error",
    ]);
  });

  test("the typecheck script checks the Bun version, then runs bun check with no build-info file", () => {
    const scripts = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8")).scripts;
    expect(scripts.typecheck).toBe("bun scripts/check-bun-version.ts && bun check --no-script --incremental false");
  });
});
