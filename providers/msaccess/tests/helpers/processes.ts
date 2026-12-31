/** What a request left behind: the readers that still run as children of this process, and its open descriptors. */
import { readdirSync, readlinkSync } from "node:fs";

/** The command lines of the readers this process has, those that ended and were not collected left out. */
export function readersLeft(): readonly string[] {
  const { stdout } = Bun.spawnSync(["ps", "-A", "-ww", "-o", "ppid=,stat=,args="]);
  return stdout
    .toString()
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter((found) => found !== null && Number(found[1]) === process.pid && !found[2]?.startsWith("Z"))
    .map((found) => found![3]!)
    .filter((args) => args.includes("reader.mjs"));
}

/**
 * The files, pipes and sockets this process has open, each by its number and what it is open on. What a runtime opens
 * for its own threads, whenever it starts one, is left out where the system tells it apart.
 */
export function descriptors(): ReadonlySet<string> {
  if (process.platform !== "linux") return new Set(readdirSync("/dev/fd"));
  return new Set(
    readdirSync("/proc/self/fd").flatMap((name) => {
      try {
        const target = readlinkSync(`/proc/self/fd/${name}`);
        return target.startsWith("anon_inode:") ? [] : [`${name} ${target}`];
      } catch {
        // The descriptor the folder itself was read by.
        return [];
      }
    }),
  );
}

/**
 * What was opened since `before` and is still open. A number of descriptors would not do: one of an earlier test that
 * was about to close when `before` was taken is gone behind it, and hides what is left.
 */
export const openedSince = (before: ReadonlySet<string>): readonly string[] =>
  [...descriptors()].filter((one) => !before.has(one));

/** Waits until `is` holds, and fails after five seconds without it. */
export async function until(is: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!is()) {
    if (Date.now() > end) throw new Error("It did not come to hold within five seconds.");
    await Bun.sleep(5);
  }
}
