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
 * The number of files, pipes and sockets this process has open. What a runtime opens for its own threads, whenever it
 * starts one, is left out where the system tells it apart.
 */
export function descriptors(): number {
  if (process.platform !== "linux") return readdirSync("/dev/fd").length;
  return readdirSync("/proc/self/fd").filter((name) => {
    try {
      return !readlinkSync(`/proc/self/fd/${name}`).startsWith("anon_inode:");
    } catch {
      // The descriptor the folder itself was read by.
      return false;
    }
  }).length;
}

/** Waits until `is` holds, and fails after five seconds without it. */
export async function until(is: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!is()) {
    if (Date.now() > end) throw new Error("It did not come to hold within five seconds.");
    await Bun.sleep(5);
  }
}
