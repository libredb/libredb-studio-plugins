/**
 * No tracked file names libredb-studio's `database-compose.yml` beyond the debt list.
 *
 * A package's live service lives in its own compose file, `providers/<name>/tests/fixtures/docker/compose.yml`, which
 * runs from anywhere with
 * `docker compose -p libredb-studio -f providers/<name>/tests/fixtures/docker/compose.yml up -d`.
 * `database-compose.yml` is a file of another repository: a citation of it sends the reader to a service this
 * repository does not hold, and nothing here tells them when that service changes or goes.
 * The files that named it when this guard landed are a debt list, studio-compose-citations.baseline.json, of each file
 * and how many times it names the file: a file not on the list, or one naming it more often than its count, fails, and
 * so does a file naming it less often, until its count is lowered or its entry removed, so the list only shrinks.
 * Some of those files are published (a provider's `src/`, manifest or build steps): a change there releases the
 * package, so they leave the list with that package's next change rather than with a fixture move.
 * A package's own compose file names it once, in the header that records the commit its services were moved from, so
 * a move adds that one entry while it removes the package's citations.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { trackedFiles } from "../helpers/repo-text-scope";

const ROOT = resolve(import.meta.dir, "../../..");

const CITED = "database-compose.yml";
const GUARD_FILE = "scripts/tests/guards/no-studio-compose-citations.test.ts";
const BASELINE_FILE = "scripts/tests/guards/studio-compose-citations.baseline.json";

const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

/** How many times each tracked file but this guard names `database-compose.yml`, by path, sorted. */
function citationCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const path of trackedFiles(ROOT)) {
    if (path === GUARD_FILE) continue;
    const count = read(path).split(CITED).length - 1;
    if (count > 0) counts[path] = count;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** The debt list, refused unless it is an object of positive whole counts. */
function readBaseline(): Record<string, number> {
  const parsed: unknown = JSON.parse(read(BASELINE_FILE));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${BASELINE_FILE} is not an object of counts by path`);
  }
  const baseline: Record<string, number> = {};
  for (const [path, count] of Object.entries(parsed)) {
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
      throw new Error(`${BASELINE_FILE}: ${path} has ${JSON.stringify(count)}, not a positive whole count`);
    }
    baseline[path] = count;
  }
  return baseline;
}

describe("no citation of libredb-studio's database-compose.yml", () => {
  test("every tracked file names it exactly as often as the debt list counts for it", () => {
    expect(
      citationCounts(),
      `a new citation: cite the package's own tests/fixtures/docker/compose.yml; a fall: lower or remove the file's count in ${BASELINE_FILE}`,
    ).toEqual(readBaseline());
  }, 120_000);
});
