/**
 * Shared pieces of the repository-wide text guards: the tracked file list and a glob matcher whose `**` spans zero or
 * more directories.
 * Ported from libredb-studio's tests/helpers/repo-text-scope.ts.
 */

/** Every tracked path, with `/` separators on every platform, as `git ls-files -z` lists them. */
export function trackedFiles(root: string): string[] {
  const proc = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root, stdout: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ls-files failed in ${root}`);
  return proc.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((file) => file.replaceAll("\\", "/"));
}

/** A glob as a whole-path matcher: `**` spans zero or more directories, `*` and `?` stay inside one. */
function globMatcher(glob: string): (path: string) => boolean {
  let pattern = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (glob.startsWith("**/", index)) {
      pattern += "(?:.*/)?";
      index += 2;
    } else if (glob.startsWith("**", index)) {
      pattern += ".*";
      index += 1;
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const regex = new RegExp(`^${pattern}$`);
  return (path) => regex.test(path);
}

/** True when the path matches any of the globs. */
export function matchesAny(globs: readonly string[]): (path: string) => boolean {
  const matchers = globs.map(globMatcher);
  return (path) => matchers.some((matches) => matches(path));
}
