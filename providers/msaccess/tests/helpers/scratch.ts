/** Folders of the test file's own, by their real path, removed behind its last test. */
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "msaccess-test-")));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

export function scratchFolder(name: string): string {
  const folder = path.join(root, name);
  mkdirSync(folder);
  return folder;
}
