import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** The repository root, three directories above this package's tests/helpers/. */
const REPOSITORY_ROOT = path.join(import.meta.dir, "../../..");

/**
 * Every engine id a provider package of the repository declares: each `engines[].id` of the manifest
 * `libredb-provider.json` of every `providers/<name>/` directory, so a package serving several type-ids has each of
 * them read. A provider directory with no manifest, a manifest with no `engines` array, or an engine with no string
 * `id` throws, naming it. The root is a parameter so a test can plant one.
 */
export function engineIds(root: string = REPOSITORY_ROOT): Set<string> {
  const providers = path.join(root, "providers");
  const ids = readdirSync(providers)
    .filter((directory) => statSync(path.join(providers, directory)).isDirectory())
    .flatMap((directory) => {
      const file = path.join(providers, directory, "libredb-provider.json");
      if (!existsSync(file)) throw new Error(`providers/${directory} holds no libredb-provider.json`);
      const manifest = JSON.parse(readFileSync(file, "utf8")) as { readonly engines?: unknown };
      if (!Array.isArray(manifest.engines))
        throw new Error(`providers/${directory}/libredb-provider.json has no engines array`);
      return manifest.engines.map((engine: unknown, index: number) => {
        const id = (engine as { readonly id?: unknown } | null)?.id;
        if (typeof id !== "string") {
          throw new Error(`providers/${directory}/libredb-provider.json: engine ${index} has no string id`);
        }
        return id;
      });
    });
  return new Set(ids);
}
