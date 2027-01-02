/**
 * The statement the release signs over the catalog package (scripts/release/statement.ts): every file of the package
 * but the signature, and the check that a tarball holds exactly the files a statement names.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CATALOG_PREDICATE_TYPE, catalogStatement, checkSignedFiles, SIGNATURE_FILE } from "../../release/statement";
import { tarballOf, tarEntry } from "../helpers/tarball";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const FILES: Readonly<Record<string, string>> = {
  "products.json": "{}\n",
  "logos/redis.svg": "<svg/>\n",
  "catalog.json": '{"sequence":74}\n',
  "needs.json": "{}\n",
};

/** A catalog package's directory of `FILES`, with a signature file beside them. */
function planted(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "statement-"));
  temporaries.push(directory);
  mkdirSync(path.join(directory, "logos"));
  for (const [file, text] of Object.entries(FILES)) writeFileSync(path.join(directory, file), text);
  writeFileSync(path.join(directory, SIGNATURE_FILE), "{}");
  return directory;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The tarball of `files`. */
const packed = (files: Readonly<Record<string, string>>): Uint8Array =>
  tarballOf(...Object.entries(files).map(([file, text]) => tarEntry(`package/${file}`, text)));

describe("the catalog's statement", () => {
  test("names every file but the signature, in order, and the package, version and sequence it is of", () => {
    expect(JSON.parse(catalogStatement(planted(), 74))).toEqual({
      _type: "https://in-toto.io/Statement/v1",
      subject: ["catalog.json", "logos/redis.svg", "needs.json", "products.json"].map((name) => ({
        name,
        digest: { sha256: sha256(FILES[name] as string) },
      })),
      predicateType: CATALOG_PREDICATE_TYPE,
      predicate: { package: "@libredb/provider-catalog", version: "1.74.0", sequence: 74 },
    });
  });

  test("holds a tarball of those files and the signature, and refuses one with a file changed, added or missing", () => {
    const statement = catalogStatement(planted(), 74);
    const whole: Record<string, string> = { ...FILES, [SIGNATURE_FILE]: "{}" };
    expect(() => checkSignedFiles(packed(whole), statement)).not.toThrow();

    const { "needs.json": _needs, ...withoutNeeds } = whole;
    const { [SIGNATURE_FILE]: _signature, ...unsigned } = whole;
    const cases: [Record<string, string>, string][] = [
      [{ ...whole, "needs.json": "{ }\n" }, "needs.json is not the file the statement names"],
      [{ ...whole, "extra.json": "{}" }, "extra.json is not the file the statement names"],
      [withoutNeeds, "needs.json is named by the statement and not in the tarball"],
      [unsigned, "catalog.sigstore.json is not in the tarball"],
    ];
    for (const [files, message] of cases) {
      expect(() => checkSignedFiles(packed(files), statement)).toThrow(
        `the catalog's tarball is not as signed: ${message}`,
      );
    }
  });
});
