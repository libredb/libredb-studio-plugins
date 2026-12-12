/**
 * The machinery of the pack test (packages/provider-sdk/tests/pack.test.ts): the npm it runs, the environment its
 * children get, the check of the directory it installs into, the closure of packages it installs beside the SDK, and a
 * bounded child process, with the tail of npm's own log when an npm step fails.
 *
 * The test installs the SDK tarball into an empty directory with npm, offline, so it proves what a developer outside
 * the repository gets and never reaches a registry. npm needs every dependency of the tarball as a tarball too, so the
 * test packs the packed manifest's `dependencies` and `@types/node`, each with the packages it depends on, from the
 * repository's own install: `dependencyClosure` finds each package directory as Node finds one, walking up
 * `node_modules` from the directory of the package that depends on it.
 *
 * `childEnvironment` and `ancestorNodeModules` repeat the two of the same name in scripts/check-lib-load.mjs, because a
 * workspace package imports nothing from outside its directory (packages/README.md, "Imports"). This copy also drops
 * every `npm_config_*` variable, which `bun run` and `npm run` set and npm reads as configuration.
 *
 * npm on POSIX is the `npm` on PATH, a link to npm-cli.js that runs under the node on PATH. On Windows the PATH entry
 * is the batch shim npm.cmd, which runs only through cmd.exe and its argument parsing, and a spawn without a shell does
 * not find it by name; so the test runs the node on PATH with the npm-cli.js beside the shim, the file the shim runs.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** What `npmCommand` looks up: the platform, a PATH lookup and a file check, injected so both branches run anywhere. */
export interface NpmLookup {
  readonly platform: NodeJS.Platform;
  readonly which: (name: string) => string | null;
  readonly exists: (file: string) => boolean;
}

/** The command words that run npm, before its arguments; a missing npm, node or npm-cli.js is refused by name. */
export function npmCommand(lookup: NpmLookup): string[] {
  if (lookup.platform !== "win32") {
    const npm = lookup.which("npm");
    if (npm === null) throw new Error("No npm on PATH: the pack test installs the SDK tarball with npm");
    return [npm];
  }
  const shim = lookup.which("npm.cmd");
  if (shim === null) throw new Error("No npm.cmd on PATH: the pack test installs the SDK tarball with npm");
  const cli = path.join(path.dirname(shim), "node_modules", "npm", "bin", "npm-cli.js");
  if (!lookup.exists(cli)) throw new Error(`No ${cli} beside ${shim}: the pack test runs npm's npm-cli.js under node`);
  const node = lookup.which("node");
  if (node === null) throw new Error("No node on PATH: the pack test runs npm's npm-cli.js under node");
  return [node, cli];
}

/**
 * The npm that answers: its version, and its major, which names the shape of its JSON answers. npm 12 answers
 * `npm pack --json` with an object keyed by package name where npm 11 answers an array. This repeats the reading of
 * scripts/release/publish.ts, because a workspace package imports nothing from outside its directory.
 */
export interface Npm {
  readonly version: string;
  readonly major: 11 | 12;
}

/** Reads `npm --version`; a version whose major is not 11 or 12 is refused, since its answers' shapes are unknown. */
export function npmOfVersion(answer: string): Npm {
  const version = answer.trim();
  const match = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version);
  if (match === null) throw new Error(`npm --version answered ${JSON.stringify(version)}`);
  const major = Number(match[1]);
  if (major !== 11 && major !== 12) {
    throw new Error(`npm ${version} is not a version the pack test reads; it reads the answers of npm 11 and npm 12`);
  }
  return { version, major };
}

/** Whether a value is the pack report of package `name`, with its tarball's file name. */
function isPackedReport(value: unknown, name: string): value is { readonly filename: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { name?: unknown }).name === name &&
    typeof (value as { filename?: unknown }).filename === "string"
  );
}

/** A refusal's view of an answer: the answer as a JSON string, cut to its first 2000 characters when longer. */
function excerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 2000) return JSON.stringify(trimmed);
  return `${JSON.stringify(trimmed.slice(0, 2000))} (the first 2000 of ${trimmed.length} characters)`;
}

/**
 * The tarball file names `npm pack <directories> --json` printed for the packages `names`, in their order: npm 11
 * answers an array of one report per package in that order, npm 12 an object keyed by package name, which holds one
 * report per name, so a pack of two packages of one name is refused under npm 12 (`packRounds` avoids one). Every
 * other answer is refused, naming the npm version and the answer.
 */
export function packedTarballs(npm: Npm, stdout: string, names: readonly string[]): string[] {
  if (npm.major === 12 && new Set(names).size !== names.length) {
    throw new Error(`npm 12 answers one report per package name, so it cannot report a pack of ${names.join(", ")}`);
  }
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    answer = undefined;
  }
  let reports: unknown[] | null = null;
  if (npm.major === 11) {
    if (Array.isArray(answer) && answer.length === names.length) reports = answer;
  } else if (typeof answer === "object" && answer !== null && !Array.isArray(answer)) {
    const byName = answer as Record<string, unknown>;
    if (Object.keys(byName).length === names.length) reports = names.map((name) => byName[name]);
  }
  if (reports === null || !reports.every((report, index) => isPackedReport(report, names[index] as string))) {
    throw new Error(`npm ${npm.version} answered npm pack --json of ${names.join(", ")} with ${excerpt(stdout)}`);
  }
  return reports.map((report) => (report as { filename: string }).filename);
}

/**
 * `items` in rounds, in order, each holding a package name at most once: a name's first occurrence in the first round,
 * its second in the second, and so on, so each round's `npm pack --json` reports every package under npm 12 too.
 */
export function packRounds<T extends { readonly name: string }>(items: readonly T[]): T[][] {
  const rounds: T[][] = [];
  const seen = new Map<string, number>();
  for (const item of items) {
    const round = seen.get(item.name) ?? 0;
    seen.set(item.name, round + 1);
    (rounds[round] ??= []).push(item);
  }
  return rounds;
}

/**
 * The child's environment: the parent's without NODE_OPTIONS, NODE_PATH and any `npm_config_*` variable (in any case),
 * with HOME and USERPROFILE at `home`.
 */
export function childEnvironment(
  parentEnv: Readonly<Record<string, string | undefined>>,
  home: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    const upper = key.toUpperCase();
    if (value === undefined || upper.startsWith("NPM_CONFIG_")) continue;
    if (upper === "NODE_PATH" || upper === "NODE_OPTIONS" || upper === "HOME" || upper === "USERPROFILE") continue;
    env[key] = value;
  }
  return { ...env, HOME: home, USERPROFILE: home };
}

/** The nearest directory above `directory` that holds a `node_modules`, or null when none does. */
export function ancestorNodeModules(directory: string, exists: (candidate: string) => boolean): string | null {
  let current = path.resolve(directory);
  const top = path.parse(current).root;
  while (current !== top) {
    current = path.dirname(current);
    if (exists(path.join(current, "node_modules"))) return current;
  }
  return null;
}

/** The fields of a package manifest the closure reads. */
export interface ClosureManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
}

/** The directory of package `name` as Node finds it from `from`: the nearest `node_modules/<name>` with a manifest. */
function packageDirectory(name: string, from: string, exists: (file: string) => boolean): string | null {
  let current = path.resolve(from);
  for (;;) {
    const candidate = path.join(current, "node_modules", name);
    if (exists(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The directories of `names`, found from `from`, and of every package they depend on (`dependencies` only), each found
 * from the directory of the package that depends on it; sorted, each once. A package not found is refused by name.
 */
export function dependencyClosure(
  names: readonly string[],
  from: string,
  exists: (file: string) => boolean,
  readManifest: (directory: string) => ClosureManifest,
): string[] {
  const found = new Set<string>();
  const pending = names.map((name) => ({ name, from, by: from }));
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const directory = packageDirectory(next.name, next.from, exists);
    if (directory === null) {
      throw new Error(
        `${next.name}, needed by ${next.by}, is not installed in any node_modules above it: run bun install`,
      );
    }
    if (found.has(directory)) continue;
    found.add(directory);
    for (const name of Object.keys(readManifest(directory).dependencies ?? {})) {
      pending.push({ name, from: directory, by: directory });
    }
  }
  return [...found].sort();
}

/** What a finished child printed and how it ended. */
export interface ChildResult {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `command` in `cwd` with `env`, killed after `timeoutMs`, and answers what it printed and how it ended. */
export async function runChild(
  command: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string>; readonly timeoutMs: number },
): Promise<ChildResult> {
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeoutMs,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, signalCode: child.signalCode, stdout, stderr };
}

/**
 * The result of a child that must succeed; any other end fails, naming the step, its exit and its standard error, and
 * adding what `detail` answers, read only then.
 */
export function succeeded(step: string, result: ChildResult, detail?: () => string): ChildResult {
  if (result.exitCode === 0 && result.signalCode === null) return result;
  const stderr = result.stderr.trim().split("\n").slice(0, 8).join("\n");
  throw new Error(
    `${step} exited ${result.exitCode} (signal ${result.signalCode}): ${stderr}${detail ? `\n${detail()}` : ""}`,
  );
}

/**
 * The last `lines` lines of the newest debug log npm wrote in `logsDirectory` (`_logs` under its cache), under their
 * file's name, or a sentence saying it wrote none. npm writes that log line by line as it runs, at every level whatever
 * `--loglevel` says, so a step killed by its timeout, which leaves its standard error empty, still shows where npm
 * was. Log names start with their run's ISO time, so the newest sorts last.
 */
export function npmLogTail(logsDirectory: string, lines: number): string {
  const logs = existsSync(logsDirectory)
    ? readdirSync(logsDirectory)
        .filter((name) => /-debug-\d+\.log$/.test(name))
        .sort()
    : [];
  const newest = logs.at(-1);
  if (newest === undefined) return `npm wrote no debug log in ${logsDirectory}`;
  const file = path.join(logsDirectory, newest);
  const tail = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .slice(-lines);
  return `the last ${tail.length} lines of ${file}:\n${tail.join("\n")}`;
}
