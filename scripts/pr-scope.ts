#!/usr/bin/env bun
/**
 * The scope of a pull request: one from outside the maintainers changes at most one provider package, because each
 * provider is reviewed, released and pinned in Studio on its own (CONTRIBUTING.md). The SDK and the root files do not
 * count. A maintainer is an author with write access or more, or the author of a branch of this repository, since
 * pushing one takes write access; that also covers the release and Dependabot pull requests.
 * The CI job "Pull Request Scope" (.github/workflows/ci.yml) runs it.
 *
 * Run: git diff --name-only <base>...<head> | bun scripts/pr-scope.ts <permission> <head repository> <repository>
 * It exits 0 for a pull request in scope, prints why to the error stream and exits 1 for one out of it, and exits 2
 * for any other command line.
 */

const PROVIDER = /^providers\/([^/]+)\//;
const MAINTAINER_PERMISSIONS: ReadonlySet<string> = new Set(["write", "maintain", "admin"]);

/** The provider packages the changed paths lie under, each once, in the order first met. */
export function changedProviders(changed: readonly string[]): string[] {
  const names = changed.map((file) => PROVIDER.exec(file)?.[1]).filter((name) => name !== undefined);
  return [...new Set(names)];
}

/** Why the pull request is out of scope, or undefined when it is in scope. */
export function scopeProblem(input: {
  changed: readonly string[];
  permission: string;
  headRepository: string;
  repository: string;
}): string | undefined {
  if (input.headRepository === input.repository || MAINTAINER_PERMISSIONS.has(input.permission)) return undefined;
  const providers = changedProviders(input.changed);
  if (providers.length <= 1) return undefined;
  return `This pull request changes ${providers.length} provider packages (${providers.join(", ")}). A pull request from outside the maintainers changes one provider package: open one pull request per provider (CONTRIBUTING.md).`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 3) {
    console.error(
      "Usage: git diff --name-only <base>...<head> | bun scripts/pr-scope.ts <permission> <head repository> <repository>",
    );
    process.exit(2);
  }
  const [permission, headRepository, repository] = args as [string, string, string];
  const changed = (await Bun.stdin.text()).split("\n").filter((line) => line !== "");
  const problem = scopeProblem({ changed, permission, headRepository, repository });
  if (problem !== undefined) {
    console.error(problem);
    process.exit(1);
  }
}
