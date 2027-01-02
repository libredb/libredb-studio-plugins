/**
 * One run of the live script: a scratch directory with the built bundle, and the files of checks, each in a process
 * of its own. What a process is handed, a key among it, goes to its standard input and into no file.
 *
 * A signal, once, ends the run: no further check starts, and checks that made something at a server get their time to
 * take it away. A second one ends everything at once and says what may be left. A process of checks has a session of
 * its own, so a terminal's Ctrl-C reaches this run alone, and its open input tells it that this run is still there.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { buildPackage } from "../../build-steps.mjs";
import { plainLines } from "./plain-output";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const ENDED = 130;

export interface Checks {
  readonly runtime: string;
  /** The file of checks, beside this one. */
  readonly file: string;
  /** What it reads from its input. */
  readonly facts: object;
  readonly secrets?: readonly string[];
  readonly ms: number;
  /** For checks that take away what they made: how long that may take, and what is said where it was not done. */
  readonly cleans?: { readonly ms: number; readonly left: string };
}

export class LiveRun {
  private readonly scratch = mkdtempSync(join(tmpdir(), "spanner-live-"));
  private readonly stop = new AbortController();
  private failed = false;
  /** Ends the process of checks that runs now, at once. */
  private kill: (() => void) | undefined;

  /** `leave` takes away what the script itself started, and is called at every end. */
  constructor(private readonly leave: () => void = () => undefined) {}

  /** Fires with the first signal. */
  get stopping(): AbortSignal {
    return this.stop.signal;
  }

  /** Builds the package, does `work` and answers the script's exit code. */
  async run(work: () => Promise<void>): Promise<number> {
    const heard = (): void => this.heard();
    for (const signal of SIGNALS) process.on(signal, heard);
    try {
      await buildPackage({ outdir: join(this.scratch, "out"), metafile: undefined });
      this.stopping.throwIfAborted();
      await work();
    } catch (error) {
      // A program this script waited for may have been ended by the same signal, which is heard a turn later.
      await new Promise((resolve) => void setImmediate(resolve));
      if (!this.stopping.aborted) throw error;
    } finally {
      this.clear();
      for (const signal of SIGNALS) process.off(signal, heard);
    }
    return this.stopping.aborted ? ENDED : this.failed ? 1 : 0;
  }

  async check({ runtime, file, facts, secrets = [], ms, cleans }: Checks): Promise<void> {
    this.stopping.throwIfAborted();
    const program = join(this.scratch, "checks.mjs");
    const entryPoints = [join(import.meta.dir, file)];
    await build({ entryPoints, outfile: program, bundle: true, platform: "node", format: "esm" });
    this.stopping.throwIfAborted();
    const child = Bun.spawn([runtime, program], { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
    let grace: ReturnType<typeof setTimeout> | undefined;
    let killed = false;
    const kill = (): void => {
      if (killed) return;
      killed = true;
      child.kill("SIGKILL");
      if (cleans !== undefined) console.log(cleans.left);
    };
    const end = (): void => {
      if (cleans === undefined) return kill();
      // The end of its input and no signal: on Windows a signal ends a process at once, with nothing taken away.
      void child.stdin.end();
      grace ??= setTimeout(kill, cleans.ms);
    };
    this.kill = kill;
    const timer = setTimeout(() => {
      console.log(`The checks did not end within ${Math.round(ms / 1_000)} s and are ended`);
      this.failed = true;
      end();
    }, ms);
    this.stopping.addEventListener("abort", end, { once: true });
    const show = async (output: ReadableStream<Uint8Array>): Promise<void> => {
      for await (const line of plainLines(output, secrets)) console.log(line);
    };
    try {
      child.stdin.write(`${JSON.stringify({ bundle: join(this.scratch, "out", "dist", "index.mjs"), ...facts })}\n`);
      await child.stdin.flush();
      const [exitCode] = await Promise.all([child.exited, show(child.stdout), show(child.stderr)]);
      if (exitCode !== 0) this.failed = true;
      // 0, 1 and 130 are the ends the checks choose themselves, each behind their own cleaning.
      if (!killed && cleans !== undefined && ![0, 1, ENDED].includes(exitCode)) console.log(cleans.left);
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      this.stopping.removeEventListener("abort", end);
      this.kill = undefined;
    }
    this.stopping.throwIfAborted();
  }

  private heard(): void {
    if (!this.stopping.aborted) {
      console.log("\nEnding: what runs is stopped and what was made is taken away. A second Ctrl-C ends at once.");
      this.stop.abort();
      return;
    }
    this.kill?.();
    this.clear();
    process.exit(ENDED);
  }

  private clear(): void {
    this.leave();
    rmSync(this.scratch, { recursive: true, force: true });
  }
}
