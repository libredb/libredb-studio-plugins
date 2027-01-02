/**
 * Says which manifests one unpacked `@libredb/provider-sdk` admits, by that SDK's own validator over its own schema.
 * needs.ts runs it once for each released SDK, in a process of its own: the SDK is code from npm, and it sees neither
 * the release's memory nor its credentials.
 *
 * Run: node scripts/release/sdk-admits.mjs <directory of the unpacked SDK>
 * A JSON list of manifests on standard input gives a JSON list of `true` and `false`, in its order, on standard output.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

// The SDK's own package.json resolves its name to itself, so its entries are found wherever its build puts them.
const own = createRequire(path.join(process.argv[2], "package.json"));
const { compileManifestValidator } = await import(pathToFileURL(own.resolve("@libredb/provider-sdk/manifest")).href);
const validator = compileManifestValidator(readFileSync(own.resolve("@libredb/provider-sdk/manifest.schema.json")));
const manifests = JSON.parse(readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(manifests.map((manifest) => validator.validate(manifest).admitted)));
