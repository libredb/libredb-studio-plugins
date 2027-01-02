/**
 * The process that reads a file, from Studio's side: what it is started with, how it may end, and that nothing of it is
 * left. A program that does as a test says stands in for the reader.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { envReader } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { type ReaderStart, startReader } from "../../src/child";
import { type Limits, LIMITS } from "../../src/limits";
import { createTurns, type Turns } from "../../src/turns";
import { fixture } from "../helpers/fixtures";
import { descriptors, openedSince, readersLeft, until } from "../helpers/processes";
import { scriptedReader } from "../helpers/reader";

const IS_WINDOWS = process.platform === "win32";
/**
 * What libuv, which starts processes for Node.js and for Bun on Windows, adds from the host's environment to any that is
 * handed on without them: the names Windows' own libraries ask for.
 */
const ADDED_ON_WINDOWS = [
  "HOMEDRIVE",
  "HOMEPATH",
  "LOGONSERVER",
  "SYSTEMDRIVE",
  "TEMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
];
const FILE = fixture("orders-2019.accdb");
const SECRET = "s3cret-word";
const env = envReader(manifest.runtime.env, (name) => process.env[name]);
const turns = createTurns(2);

interface Options extends Partial<ReaderStart> {
  readonly limits?: Partial<Limits>;
  readonly turns?: Turns;
}

const starting = (program: string, { limits, turns: own = turns, ...start }: Options = {}) =>
  startReader(
    { program, turns: own, limits: { ...LIMITS, ...limits } },
    {
      path: FILE,
      password: undefined,
      env,
      work: "read",
      signal: new AbortController().signal,
      deadline: Date.now() + 20_000,
      ...start,
    },
  );

/** Starts `text` as the reader and asks it once. */
async function asking(text: string, options: Options = {}): Promise<unknown> {
  const reader = await starting(scriptedReader(text), options);
  return reader.ask({ op: "open" }).finally(() => reader.end());
}

afterEach(() => {
  expect(readersLeft()).toEqual([]);
});

test("the reader has the file at 3, a program and flags for its arguments, and four names in its environment", async () => {
  const text = `import { fstatSync } from "node:fs";
asked((said) => say({ args: process.execArgv.concat(process.argv.slice(1)), env: process.env, size: fstatSync(3).size, said }));`;
  const answer = (await asking(text, { password: SECRET })) as Record<string, unknown>;
  const { args, env: handed, size, said } = answer as { args: string[]; env: object; size: number; said: object };
  expect(size).toBe(Bun.file(FILE).size);
  expect(said).toMatchObject({ op: "open", password: SECRET });
  const [program] = args.slice(-1);
  expect(args).toEqual(["--max-old-space-size=128", "--permission", `--allow-fs-read=${program}`, program!]);
  expect(handed).toMatchObject({ TZ: "UTC" });
  // On Linux and macOS a runtime may add names of its own, and none of the host's.
  const names = Object.keys(handed).filter((name) => process.env[name] !== undefined);
  const known = ["PATH", "TZ", "SystemRoot", "ELECTRON_RUN_AS_NODE", ...(IS_WINDOWS ? ADDED_ON_WINDOWS : [])];
  expect(names.filter((name) => !known.includes(name))).toEqual([]);
  expect(JSON.stringify([args, handed])).not.toContain(SECRET);
  // Written as the JSON writes it, which doubles the signs between Windows' folders.
  expect(JSON.stringify([args, handed])).not.toContain(JSON.stringify(FILE).slice(1, -1));
});

test("the password goes with the first request and with no later one", async () => {
  const reader = await starting(scriptedReader("asked((said) => say(said));"), { password: SECRET });
  expect(await reader.ask({ op: "next" })).toMatchObject({ password: SECRET } as object);
  expect(await reader.ask({ op: "next" })).toEqual({ op: "next" } as never);
  await reader.end();
});

test("the permission model refuses the reader a second file, a write, a process and a thread", async () => {
  const answer = await asking(
    `import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, readSync } from "node:fs";
import { Worker } from "node:worker_threads";
const code = (work) => { try { work(); return "done"; } catch (error) { return error.code; } };
asked((said) => say({
  own: code(() => readSync(3, Buffer.alloc(4), 0, 4, 0)),
  other: code(() => readFileSync(${JSON.stringify(import.meta.path)})),
  write: code(() => writeFileSync(${JSON.stringify(`${FILE}.new`)}, "x")),
  process: code(() => spawnSync(process.execPath, ["-v"])),
  thread: code(() => new Worker("1", { eval: true })),
}));`,
  );
  expect(answer).toEqual({
    own: "done",
    other: "ERR_ACCESS_DENIED",
    write: "ERR_ACCESS_DENIED",
    process: "ERR_ACCESS_DENIED",
    thread: "ERR_ACCESS_DENIED",
  });
});

describe("a reader that does not answer", () => {
  test("in a loop is ended at its time, and the sentence names that time", async () => {
    await expect(asking("for (;;);", { limits: { readMs: 300 } })).rejects.toMatchObject({
      kind: "timeout",
      message:
        "The read took longer than 0.3 seconds and was ended. Name fewer columns, or put the condition on a text or whole number column.",
    });
    await expect(asking("for (;;);", { limits: { lookMs: 300 }, work: "look" })).rejects.toMatchObject({
      message: "Reading the file took longer than 0.3 seconds and was ended.",
    });
  });

  test("is ended before the call's own time is over, and one whose time is over is not started", async () => {
    const deadline = Date.now() + 600;
    await expect(asking("for (;;);", { deadline })).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now()).toBeLessThan(deadline + 200);
    await expect(asking("for (;;);", { deadline: Date.now() - 1 })).rejects.toMatchObject({ kind: "timeout" });
  });

  test("whose memory grows is ended by its heap's limit", async () => {
    const text = 'const kept = []; for (let i = 0; ; i += 1) kept.push({ i, text: "x" + i });';
    await expect(asking(text, { limits: { heapMiB: 16 } })).rejects.toMatchObject({
      kind: "query",
      message:
        "Reading this took more memory than one read may use, a heap of 16 MiB and 512 MiB in all, so it was ended. The file may be damaged.",
    });
  });

  test("whose line has no end is ended at the most one line may take", async () => {
    const text = 'const part = "x".repeat(65536); const more = () => process.stdout.write(part, more); more();';
    await expect(asking(text)).rejects.toMatchObject({ message: expect.stringContaining("more than it may") });
  });

  test("ends by itself: its exit code is told, and nothing it wrote", async () => {
    await expect(asking(`console.error("${SECRET}"); process.exitCode = 7;`)).rejects.toMatchObject({
      kind: "connection",
      message: "The process that reads the file ended without an answer (exit code 7).",
    });
    await expect(asking("process.exitCode = 3;")).rejects.toMatchObject({ kind: "timeout" });
    await expect(asking("process.exitCode = 4;", { limits: { residentMiB: 90 } })).rejects.toMatchObject({
      kind: "query",
      message: expect.stringContaining("and 90 MiB in all"),
    });
    // Windows has no signals: a process that is sent one ends with exit code 1.
    await expect(asking('process.kill(process.pid, "SIGTERM");')).rejects.toMatchObject({
      message: expect.stringContaining(IS_WINDOWS ? "(exit code 1)" : "(signal SIGTERM)"),
    });
  });

  test("answers what is no answer, or before it was asked", async () => {
    for (const answer of ['console.log("no JSON")', "say(5)", "say(null)"]) {
      await expect(asking(`asked(() => ${answer});`)).rejects.toMatchObject({ kind: "connection" });
    }
    await expect(asking('asked(() => say({ error: "toString" }));')).rejects.toMatchObject({ kind: "connection" });
    await expect(asking('asked(() => say({ error: "wrong-value", takes: "toString" }));')).rejects.toMatchObject({
      kind: "connection",
    });
    const reader = await starting(scriptedReader("say({}); asked(() => {});"));
    await reader.gone;
    await expect(reader.ask({ op: "open" })).rejects.toMatchObject({ kind: "connection" });
  });
});

test("a failure the reader tells is the package's own sentence", async () => {
  await expect(asking('asked(() => say({ error: "no-table" }));')).rejects.toMatchObject({
    kind: "query",
    message: expect.stringContaining("no table of that name"),
  });
});

test("a program that cannot start gives its turn back, and its descriptor", async () => {
  const one = createTurns(1);
  const nowhere = envReader(manifest.runtime.env, (name) => (name === "PATH" ? "/nowhere" : undefined));
  const before = descriptors();
  for (let time = 0; time < 3; time += 1) {
    const reader = await starting(scriptedReader(""), { turns: one, env: nowhere });
    await expect(reader.ask({ op: "open" })).rejects.toMatchObject({
      kind: "connection",
      message: "The process that reads the file did not start (ENOENT).",
    });
  }
  await expect(starting(scriptedReader(""), { turns: one, path: `${FILE}.missing` })).rejects.toMatchObject({
    message: expect.stringContaining("no file at this path"),
  });
  await one.take(new AbortController().signal, 100);
  expect(openedSince(before)).toEqual([]);
});

describe("the turns", () => {
  const WAITS = "asked(() => {});";

  test("a third reader starts when one of two has gone", async () => {
    const own = createTurns(2);
    const [first, second] = await Promise.all([1, 2].map(() => starting(scriptedReader(WAITS), { turns: own })));
    let isStarted = false;
    const third = starting(scriptedReader(WAITS), { turns: own }).then((reader) => ((isStarted = true), reader));
    await until(() => readersLeft().length === 2);
    expect(isStarted).toBe(false);
    await first!.end();
    await (await third).end();
    await second!.end();
  });

  test("a request that is stopped while it waits starts nothing", async () => {
    const own = createTurns(1);
    const first = await starting(scriptedReader(WAITS), { turns: own });
    const stop = new AbortController();
    const second = starting(scriptedReader(WAITS), { turns: own, signal: stop.signal });
    stop.abort();
    await expect(second).rejects.toMatchObject({ kind: "cancelled" });
    expect(readersLeft()).toHaveLength(1);
    await first.end();
  });

  test("two readers nobody asks any more keep a third out for no longer than their own time", async () => {
    const own = createTurns(2);
    const text = "asked(() => say({}));";
    const open = await Promise.all(
      [1, 2].map(() => starting(scriptedReader(text), { turns: own, limits: { readMs: 700 } })),
    );
    for (const reader of open) await reader.ask({ op: "next" });
    const started = performance.now();
    const third = await starting(scriptedReader(text), { turns: own });
    expect(performance.now() - started).toBeLessThan(2_000);
    await third.end();
    for (const reader of open) await expect(reader.ask({ op: "next" })).rejects.toMatchObject({ kind: "timeout" });
  });
});
