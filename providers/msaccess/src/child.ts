/**
 * The reader: a child process for one request, since the library that reads the file is synchronous and would stop
 * Studio's process for as long as it reads. It is handed an open read-only descriptor as its number 3 and no path, and
 * runs under Node's permission model with the right to read its own program alone. The password goes to it on stdin,
 * never in an argument or the environment.
 *
 * SIGKILL ends it: at its last answer, on a stop, at the end of its time and with the session. Its time runs from its
 * start to its end, what passes between two parts of a result included, so a result nobody reads on gives its turn
 * back. A failure is told once the process is gone, so nothing of a request is left when its caller hears of it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import type { EnvReader } from "@libredb/provider-sdk/calls";
import { connectionError, MsaccessError, outOfMemory, outOfTime, readerFailure, type Work } from "./errors";
import { withAccessFile } from "./files";
import { type Limits, LINE_BYTES } from "./limits";
import {
  type Answered,
  type Asked,
  type Failure,
  type Operation,
  OUT_OF_MEMORY_CODE,
  OUT_OF_TIME_CODE,
  type Preamble,
} from "./messages";
import { stopOf, type Turns } from "./turns";

/** What every reader of the provider shares. */
export interface ReaderHost {
  /** The reader's program, by its real path. */
  readonly program: string;
  readonly turns: Turns;
  readonly limits: Limits;
}

export interface ReaderStart {
  readonly path: string;
  readonly password: string | undefined;
  readonly env: EnvReader;
  readonly work: Work;
  readonly signal: AbortSignal;
  /** The call's own end, in the time of `Date.now()`. */
  readonly deadline: number;
}

export interface Reader {
  /** Asks for one answer. A reader is asked one thing at a time. */
  ask<Op extends Operation>(asked: Asked<Op>): Promise<Answered<Op>>;
  /** Ends the reader, and waits until it is gone. */
  end(): Promise<void>;
  /** Settles when the process has gone, whatever ended it. */
  readonly gone: Promise<void>;
}

/**
 * The names the reader is handed, each as the manifest declares it and as the reader receives it: PATH, where the
 * spawner looks for `node`; SystemRoot, which Node needs on Windows; and what keeps the binary of an Electron host in
 * its Node mode.
 */
const HANDED: ReadonlyArray<readonly [declared: string, handed: string]> = [
  ["PATH", "PATH"],
  ["SYSTEMROOT", "SystemRoot"],
  ["ELECTRON_RUN_AS_NODE", "ELECTRON_RUN_AS_NODE"],
];

function environment(env: EnvReader): NodeJS.ProcessEnv {
  // The library writes the year of an extended date in local time.
  const handed: Record<string, string> = { TZ: "UTC" };
  for (const [declared, name] of HANDED) {
    const value = env.get(declared);
    if (value !== undefined) handed[name] = value;
  }
  return handed as NodeJS.ProcessEnv;
}

/** The host's own binary where the host is Node.js, and `node` from PATH under Bun. */
const executable = (): string => (process.versions.bun === undefined ? process.execPath : "node");

function spawnReader({ program, limits }: ReaderHost, env: EnvReader, fd: number): ChildProcess {
  const flags = [`--max-old-space-size=${limits.heapMiB}`, "--permission", `--allow-fs-read=${program}`];
  return spawn(executable(), [...flags, program], { stdio: ["pipe", "pipe", "pipe", fd], env: environment(env) });
}

const notStarted = (error: unknown): MsaccessError =>
  connectionError(
    `The process that reads the file did not start (${(error as NodeJS.ErrnoException).code ?? "no code"}).`,
  );

/** The time left of the call, less the second its answer needs, and no more than the limit of the work. */
function timeOf({ work, deadline }: ReaderStart, { readMs, lookMs }: Limits): number {
  const left = deadline - Date.now();
  return Math.min(work === "read" ? readMs : lookMs, Math.max(left - 1_000, left / 2));
}

/** How much of the reader's stderr is kept. It is read for one thing, and shown nowhere. */
const STDERR_BYTES = 16 * 1024;
const HEAP_ENDED = "heap out of memory";
const NEWLINE = 0x0a;

interface Waiting {
  resolve(answer: unknown): void;
  reject(error: unknown): void;
}

export async function startReader(host: ReaderHost, start: ReaderStart): Promise<Reader> {
  const { signal, work, password } = start;
  const { limits } = host;
  const give = await host.turns.take(signal, timeOf(start, limits));
  const ms = timeOf(start, limits);
  let child: ChildProcess;
  try {
    if (signal.aborted) throw stopOf(signal, () => outOfTime(work, ms));
    if (ms <= 0) throw outOfTime(work, ms);
    child = withAccessFile(start.path, ({ fd }) => {
      try {
        return spawnReader(host, start.env, fd);
      } catch (error) {
        throw notStarted(error);
      }
    });
  } catch (error) {
    give();
    throw error;
  }

  let failure: unknown;
  let waiting: Waiting | undefined;
  let isGone = false;
  let stderr = "";

  const stop = (reason: unknown): void => {
    failure ??= reason;
    child.kill("SIGKILL");
  };
  const late = (): MsaccessError => outOfTime(work, ms);
  const stopped = (): void => stop(stopOf(signal, late));
  const timer = setTimeout(() => stop(late()), ms);
  signal.addEventListener("abort", stopped, { once: true });

  const gone = new Promise<void>((resolve) => {
    const over = (reason: () => MsaccessError): void => {
      if (isGone) return;
      isGone = true;
      failure ??= reason();
      clearTimeout(timer);
      signal.removeEventListener("abort", stopped);
      give();
      resolve();
      waiting?.reject(failure);
      waiting = undefined;
    };
    child.on("error", (error) => {
      // A process that did start tells its end by "close".
      if (child.pid === undefined) over(() => notStarted(error));
    });
    child.on("close", (code, by) =>
      over(() => {
        if (code === OUT_OF_TIME_CODE) return late();
        if (code === OUT_OF_MEMORY_CODE || stderr.includes(HEAP_ENDED)) return outOfMemory(limits);
        const how = code === null ? `signal ${by}` : `exit code ${code}`;
        return connectionError(`The process that reads the file ended without an answer (${how}).`);
      }),
    );
  });

  const answered = (line: Buffer): void => {
    const asked = waiting;
    let answer: unknown;
    try {
      answer = JSON.parse(line.toString("utf8"));
    } catch {
      answer = undefined;
    }
    if (asked === undefined || typeof answer !== "object" || answer === null) {
      stop(connectionError("The process that reads the file answered something else than it was asked."));
      return;
    }
    if (Object.hasOwn(answer, "error")) {
      stop(
        readerFailure(answer as Failure) ??
          connectionError("The process that reads the file told a failure this package does not know."),
      );
      return;
    }
    waiting = undefined;
    asked.resolve(answer);
  };

  let parts: Buffer[] = [];
  let bytes = 0;
  const readOn = (chunk: Buffer): void => {
    let from = 0;
    for (;;) {
      // A line before this one may have been the reader's last word.
      if (failure !== undefined) return;
      const end = chunk.indexOf(NEWLINE, from);
      const part = chunk.subarray(from, end === -1 ? undefined : end);
      bytes += part.length;
      if (bytes > LINE_BYTES) {
        parts = [];
        stop(connectionError("The process that reads the file answered more than it may."));
        return;
      }
      parts.push(part);
      if (end === -1) return;
      const line = Buffer.concat(parts);
      parts = [];
      bytes = 0;
      from = end + 1;
      answered(line);
    }
  };
  // A spawn that failed made no pipes. A pipe that breaks is told by the end of the process.
  child.stdout?.on("data", readOn).on("error", () => {});
  child.stderr
    ?.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_BYTES) stderr += chunk.toString("latin1");
    })
    .on("error", () => {});
  child.stdin?.on("error", () => {});

  let preamble: Preamble | undefined = {
    withinMs: ms,
    residentMiB: limits.residentMiB,
    ...(password === undefined ? {} : { password }),
  };
  return {
    gone,
    async ask<Op extends Operation>(asked: Asked<Op>): Promise<Answered<Op>> {
      if (failure !== undefined || isGone) {
        await gone;
        throw failure;
      }
      const line = `${JSON.stringify({ ...preamble, ...asked })}\n`;
      preamble = undefined;
      const answer = new Promise<unknown>((resolve, reject) => {
        waiting = { resolve, reject };
      });
      child.stdin?.write(line);
      return (await answer) as Answered<Op>;
    },
    end() {
      stop(connectionError("The process that reads the file was ended."));
      return gone;
    },
  };
}
