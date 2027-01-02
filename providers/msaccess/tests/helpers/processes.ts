/** What a request left behind: the readers that still run as children of this process, and its open descriptors. */
import { fstatSync, readdirSync, readlinkSync } from "node:fs";

/**
 * The command that lists processes, one a line: the parent, a state and the command line. Windows has no `ps`, and the
 * one Git for Windows brings lists its own programs alone; of a process that ended and was not collected it says that no
 * thread is left.
 */
function listing(platform: NodeJS.Platform, parent: number): readonly string[] {
  if (platform !== "win32") return ["ps", "-A", "-ww", "-o", "ppid=,stat=,args="];
  const query = `Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent} AND ThreadCount > 0'`;
  const line = "[Console]::Out.WriteLine('{0} R {1}', $_.ParentProcessId, $_.CommandLine)";
  return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `${query} | ForEach-Object { ${line} }`];
}

/** The command lines of the readers this process has, those that ended and were not collected left out. */
export function readersLeft(): readonly string[] {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...listing(process.platform, process.pid)]);
  if (exitCode !== 0) throw new Error(`The processes could not be listed (exit code ${exitCode}): ${stderr}`);
  return stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter((found) => found !== null && Number(found[1]) === process.pid && !found[2]?.startsWith("Z"))
    .map((found) => found![3]!)
    .filter((args) => args.includes("reader.mjs"));
}

/** More descriptors than a test ever has open at once. */
const NUMBERS = 1_024;

/** The numbers that are open, each asked for, since Windows has no folder of them. Its pipes and sockets have none. */
export function numbersOpen(): ReadonlySet<string> {
  const isOpen = (fd: number): boolean => {
    try {
      fstatSync(fd);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "EBADF";
    }
  };
  return new Set(
    Array.from({ length: NUMBERS }, (_, fd) => fd)
      .filter(isOpen)
      .map(String),
  );
}

/**
 * The files, pipes and sockets this process has open, each by its number and what it is open on. What a runtime opens
 * for its own threads, whenever it starts one, is left out where the system tells it apart.
 */
export function descriptors(): ReadonlySet<string> {
  if (process.platform === "win32") return numbersOpen();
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
