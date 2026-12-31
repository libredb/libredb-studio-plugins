/**
 * The release archives of the live check. Each is loaded once from Apache, held to the SHA-512 it was published with,
 * and kept outside of the repository for the next run. Nothing of one runs but in the container.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const SHA512: Readonly<Record<string, string>> = {
  "2.5.16":
    "a9ee6a507344a5f670ef7685503f399f1b9bc6d4ba7df1b5af71ca54c13deddabfbabedcbe43e2c3dc95d535adf7ebd6e6ad6c70e7d0011b39d3ee1e6eed7781",
  "2.6.7":
    "9f8630ce74660486aea32c750b7dcd2a2f13a78a2f533bf39410285c9e30100dd6d7d9882a24da00da712a3ef27ab6a0b69d7b4cb8e9dbe9651e07dedca28dc7",
  "3.0.1":
    "6a8422dd8cb7ce721d9fcbb0f185b00316aa2be12c4545385e5f3779683b483fbcd115a619c0802fce08dc8cb2b6db6790e6fe8d19ee752b21050214d03701dc",
};
export const VERSIONS = ["3.0.1", "2.6.7", "2.5.16"];

/** Where the archives are kept. */
export const ARCHIVES = process.env.LIBREDB_LIVE_HBASE_ARCHIVES ?? join(homedir(), ".cache", "libredb-live", "hbase");

async function load(name: string, version: string, to: string): Promise<void> {
  // A release leaves the first place once there is a newer one of its line, and stays in the second.
  for (const place of ["https://downloads.apache.org/hbase", "https://archive.apache.org/dist/hbase"]) {
    // oxlint-disable-next-line no-await-in-loop -- the second place is asked only where the first has it no longer.
    const answer = await fetch(`${place}/${version}/${name}`);
    if (answer.status === 404) continue;
    if (!answer.ok || answer.body === null) throw new Error(`${place} answered with ${answer.status}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pipeline(Readable.fromWeb(answer.body as never), createWriteStream(to));
    return;
  }
  throw new Error(`Apache has no archive ${name}`);
}

/** Makes sure of the archive of `version`, and answers its SHA-512. */
export async function archiveOf(version: string): Promise<string> {
  const published = SHA512[version];
  if (published === undefined) throw new Error(`no archive is pinned for HBase ${version}`);
  const name = `hbase-${version}-bin.tar.gz`;
  const file = join(ARCHIVES, name);
  mkdirSync(ARCHIVES, { recursive: true });
  if (!existsSync(file)) {
    console.log(`loading ${name}, some 350 MB`);
    await load(name, version, `${file}.part`);
    renameSync(`${file}.part`, file);
  }
  const hash = createHash("sha512");
  await pipeline(createReadStream(file), hash);
  if (hash.digest("hex") !== published) throw new Error(`${file} is not the archive that was published`);
  return published;
}
