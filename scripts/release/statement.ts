/**
 * What the release signs of the catalog package: an in-toto statement that names every file of the package with its
 * sha256, and the package, version and sequence they are of. The signature is published beside the files it names, as
 * `catalog.sigstore.json`, so whoever holds the package can prove it with no registry and no network: one that came
 * through a mirror, as a file, or out of a Studio's own store.
 *
 * npm's provenance of the same package says as much of its tarball, which a reader of an unpacked copy no longer has.
 * The statement's own predicate type keeps the two apart, so that neither stands in for the other.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CATALOG_NAME, catalogVersion, filesInTarball } from "./catalog";

/** The signature's file in the catalog package: a Sigstore bundle, the one file the statement does not name. */
export const SIGNATURE_FILE = "catalog.sigstore.json";

/** The type of the statement's predicate; a reader refuses a statement of any other. */
export const CATALOG_PREDICATE_TYPE = "https://github.com/libredb/libredb-studio-plugins/provider-catalog/v1";

/** A file the statement names. */
interface Subject {
  readonly name: string;
  readonly digest: { readonly sha256: string };
}

/** The sha256 of a file's bytes, as a subject states it. */
function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The statement over the catalog package's written `directory`, whose catalog has the sequence `sequence`. */
export function catalogStatement(directory: string, sequence: number): string {
  const subject = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file): Subject => ({
      name: path.relative(directory, file).split(path.sep).join("/"),
      digest: { sha256: sha256(readFileSync(file)) },
    }))
    .filter(({ name }) => name !== SIGNATURE_FILE)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  return JSON.stringify({
    _type: "https://in-toto.io/Statement/v1",
    subject,
    predicateType: CATALOG_PREDICATE_TYPE,
    predicate: { package: CATALOG_NAME, version: catalogVersion(sequence), sequence },
  });
}

/**
 * Refuses a packed `tarball` that does not hold exactly the files `statement` names, each with its sha256, and the
 * signature. npm packs after the signature is made, and a file it left out, added or changed would make every reader
 * refuse the catalog.
 */
export function checkSignedFiles(tarball: Uint8Array, statement: string): void {
  const refuse = (what: string): never => {
    throw new Error(`the catalog's tarball is not as signed: ${what}`);
  };
  const files = filesInTarball(tarball);
  if (!files.delete(SIGNATURE_FILE)) refuse(`${SIGNATURE_FILE} is not in the tarball`);
  const { subject } = JSON.parse(statement) as { subject: readonly Subject[] };
  const named = new Map(subject.map(({ name, digest }) => [name, digest.sha256]));
  for (const [file, bytes] of files) {
    if (named.get(file) !== sha256(bytes)) refuse(`${file} is not the file the statement names`);
    named.delete(file);
  }
  for (const file of named.keys()) refuse(`${file} is named by the statement and not in the tarball`);
}

/** How long the signing may take: the token, the certificate, the log entry and the check, each asked more than once. */
const SIGN_TIMEOUT_MS = 600_000;

/**
 * The Sigstore bundle of `statement`, signed and verified by sign-statement.mjs in a process whose environment is
 * `environment` and nothing else of this one's.
 */
export function signStatement(statement: string, environment: Readonly<Record<string, string | undefined>>): string {
  const finished = spawnSync("node", [path.join(import.meta.dir, "sign-statement.mjs")], {
    env: { ...environment },
    input: statement,
    encoding: "utf8",
    timeout: SIGN_TIMEOUT_MS,
  });
  if (finished.status !== 0) {
    const reason = finished.error?.message ?? `exit ${finished.status}`;
    throw new Error(`the catalog could not be signed (${reason}): ${(finished.stderr ?? "").trim()}`);
  }
  return finished.stdout;
}
