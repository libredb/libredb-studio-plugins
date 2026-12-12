/**
 * Every gate and proof a provider's `writeReach` names is a real export, so renaming or deleting the symbol breaks
 * this test instead of leaving a declaration that names nothing.
 *
 * It proves the symbol exists and is a function or a frozen table, not that the symbol keeps the claim: each engine's
 * own tests hold that. A proof's module is a path relative to its package's root, and must stay under it.
 * Ported from libredb-studio's tests/unit/db/write-reach-proofs.test.ts, which read the provider packages while they
 * lived in its tree.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

/** A write path proof as a manifest states it: the module, relative to the package root, and its exported symbol. */
interface WriteProof {
  readonly module: string;
  readonly symbol: string;
}

/** Every write path proof a provider package's manifest states, by package and engine. */
function packageProofs(): Array<{ readonly label: string; readonly directory: string; readonly proof: WriteProof }> {
  const named: Array<{ label: string; directory: string; proof: WriteProof }> = [];
  for (const directory of providerPackageDirectories(REPOSITORY_ROOT) as string[]) {
    const manifest = JSON.parse(
      readFileSync(join(REPOSITORY_ROOT, directory, "libredb-provider.json"), "utf8"),
    ) as ProviderManifest;
    for (const engine of manifest.engines) {
      for (const [path, reach] of Object.entries(engine.safeguards.writePaths)) {
        if (!("proof" in reach) || reach.proof === undefined) continue;
        named.push({ label: `${directory} ${engine.id} ${path}`, directory, proof: reach.proof });
      }
    }
  }
  return named;
}

/** What is wrong with `proof` under `packageRoot`, as findings: an empty list when it names a kept export. */
async function proofFindings(packageRoot: string, proof: WriteProof): Promise<string[]> {
  const located = resolve(packageRoot, proof.module);
  if (relative(packageRoot, located).startsWith("..")) return [`${proof.module} climbs out of its package`];
  if (!existsSync(located)) return [`${proof.module} names no file`];
  const loaded = (await import(located)) as Record<string, unknown>;
  const exported = loaded[proof.symbol];
  const kept = typeof exported === "function" || (typeof exported === "object" && Object.isFrozen(exported));
  return kept ? [] : [`${proof.module} exports no function or frozen table ${proof.symbol}`];
}

const PACKAGE_PROOFS = packageProofs();

describe("a package engine's write path proof names a module of its package", () => {
  test("the census found a proof in more than one package", () => {
    expect(new Set(PACKAGE_PROOFS.map((entry) => entry.directory)).size).toBeGreaterThan(1);
  });

  test.each(PACKAGE_PROOFS.map((entry) => [entry.label, entry] as const))(
    "%s: resolves under the package's root to an exported function or frozen table",
    async (_label, { directory, proof }) => {
      expect(await proofFindings(join(REPOSITORY_ROOT, directory), proof)).toEqual([]);
    },
  );
});

describe("a planted proof", () => {
  const root = mkdtempSync(join(tmpdir(), "write-reach-proofs-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const packageRoot = join(root, "providers", "planted");
  mkdirSync(join(packageRoot, "src"), { recursive: true });
  writeFileSync(join(root, "outside.ts"), "export function gate(): void {}\n");
  writeFileSync(
    join(packageRoot, "src", "gates.ts"),
    [
      "export function gate(): void {}",
      "export const FROZEN = Object.freeze({ read: true });",
      "export const OPEN = { read: true };",
      "",
    ].join("\n"),
  );

  test("a function and a frozen table are kept", async () => {
    expect(await proofFindings(packageRoot, { module: "src/gates.ts", symbol: "gate" })).toEqual([]);
    expect(await proofFindings(packageRoot, { module: "src/gates.ts", symbol: "FROZEN" })).toEqual([]);
  });

  test.each([
    [{ module: "../../outside.ts", symbol: "gate" }, "../../outside.ts climbs out of its package"],
    [{ module: "src/gone.ts", symbol: "gate" }, "src/gone.ts names no file"],
    [{ module: "src/gates.ts", symbol: "renamed" }, "src/gates.ts exports no function or frozen table renamed"],
    [{ module: "src/gates.ts", symbol: "OPEN" }, "src/gates.ts exports no function or frozen table OPEN"],
  ])("%p fails by name", async (proof, finding) => {
    expect(await proofFindings(packageRoot, proof)).toEqual([finding]);
  });
});
