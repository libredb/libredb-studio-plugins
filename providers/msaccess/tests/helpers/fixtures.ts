/** The sample files, unpacked once for each process that asks for one (tests/fixtures/README.md says what each is). */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { scratchFolder } from "./scratch";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
let folder: string | undefined;

/** The password of `password.accdb` and `password.mdb`. */
export const PASSWORD = "password";

export function fixture(name: string): string {
  folder ??= scratchFolder("fixtures");
  const file = path.join(folder, name);
  if (!existsSync(file)) writeFileSync(file, gunzipSync(readFileSync(path.join(FIXTURES, `${name}.gz`))));
  return file;
}

/** A changed copy of a sample file. */
export function changed(name: string, as: string, change: (bytes: Buffer) => Buffer): string {
  const file = `${fixture(name)}.${as}`;
  writeFileSync(file, change(readFileSync(fixture(name))));
  return file;
}
