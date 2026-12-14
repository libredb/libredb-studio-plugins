/**
 * Every provider package declares the SDK, so an SDK release reaches it.
 *
 * A provider package bundles the SDK code it uses into its `dist/`, so a change to that code reaches Studio only when
 * the provider is rebuilt and released. Changesets releases a package for a dependency's release only when the
 * package's package.json declares that dependency, so each provider package states
 * `"@libredb/provider-sdk": "workspace:*"` in `dependencies` and in no other field (CONTRIBUTING.md, "Changesets"):
 * - `workspace:*` reads as the SDK's current version exactly, so every SDK release leaves the range and every
 *   provider gets a patch release; `workspace:^` would skip an SDK patch, and the version step leaves `workspace:*`
 *   as written.
 * - `dependencies` is the field whose dependents Changesets releases; for a `devDependencies` entry it releases none.
 * The published package.json carries no `dependencies` (scripts/release/published-form.ts), so the entry never
 * reaches the registry.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const SDK = "@libredb/provider-sdk";
const RANGE = "workspace:*";
const OTHER_FIELDS = ["devDependencies", "peerDependencies", "optionalDependencies"] as const;

type Manifest = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Why the package.json of the provider package at `directory` does not declare the SDK as the rule asks, or null. */
function sdkDependencyFinding(directory: string, manifest: Manifest): string | null {
  for (const field of OTHER_FIELDS) {
    const members = manifest[field];
    if (isRecord(members) && SDK in members) {
      return `${directory}/package.json declares "${SDK}" in ${field}: declare it in dependencies only`;
    }
  }
  const dependencies = manifest.dependencies;
  const stated = isRecord(dependencies) ? dependencies[SDK] : undefined;
  if (stated === undefined) {
    return `${directory}/package.json does not declare "${SDK}": add "${SDK}": "${RANGE}" to its dependencies`;
  }
  if (stated !== RANGE) {
    return `${directory}/package.json declares "${SDK}" at ${JSON.stringify(stated)}, not "${RANGE}"`;
  }
  return null;
}

describe("every provider package declares the SDK", () => {
  test("each provider package states the SDK in dependencies at workspace:*", () => {
    const directories: string[] = providerPackageDirectories(REPOSITORY_ROOT);
    expect(directories.length).toBeGreaterThan(0);
    const findings = directories.flatMap((directory) => {
      const manifest = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, directory, "package.json"), "utf8"));
      const finding = sdkDependencyFinding(directory, manifest);
      return finding === null ? [] : [finding];
    });
    expect(findings).toEqual([]);
  });

  test("a package without the declaration is named", () => {
    expect(sdkDependencyFinding("providers/a", { devDependencies: { pg: "8.0.0" } })).toBe(
      `providers/a/package.json does not declare "${SDK}": add "${SDK}": "${RANGE}" to its dependencies`,
    );
  });

  test.each(OTHER_FIELDS)("a declaration in %s is named, since Changesets releases no dependent of it", (field) => {
    expect(sdkDependencyFinding("providers/a", { dependencies: { [SDK]: RANGE }, [field]: { [SDK]: RANGE } })).toBe(
      `providers/a/package.json declares "${SDK}" in ${field}: declare it in dependencies only`,
    );
  });

  test.each(["workspace:^", "^0.4.0", "0.4.0"])("a declaration at %s is named", (range) => {
    expect(sdkDependencyFinding("providers/a", { dependencies: { [SDK]: range } })).toBe(
      `providers/a/package.json declares "${SDK}" at ${JSON.stringify(range)}, not "${RANGE}"`,
    );
  });
});
