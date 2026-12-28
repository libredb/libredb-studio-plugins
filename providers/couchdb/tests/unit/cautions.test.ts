/** Test Connection's cautions: what each says, and that a connection that lacks nothing has none. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { NO_ADMIN, NOT_ALLOWED, refused, Status, scripted } from "../helpers/scripted";

const UP = { up: { status: "ok" } };
const cautions = async (
  replies: Parameters<typeof scripted>[0],
  { version = "3.5.4", database }: { version?: string; database?: string } = {},
) => (await checkCautions(scripted({ ...UP, ...replies }).send, { version, database })).map(({ id }) => id);

test("a server that lacks nothing has none", async () => {
  for (const version of ["3.4.0", "3.5.4", "3.5.12"]) {
    // oxlint-disable-next-line no-await-in-loop -- one version at a time, so a failure names its own.
    expect(await cautions({ databases: ["a"] }, { version })).toEqual([]);
  }
  expect(await cautions({ database: {} }, { database: "a" })).toEqual([]);
});

test("another version is said, with its own", async () => {
  for (const version of ["3.3.3", "3.6.0", "4.0.0", "3.50.1", "2.3.1"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect(await cautions({ databases: ["a"] }, { version })).toEqual(["version-not-tested"]);
  }
  const { send } = scripted({ ...UP, databases: ["a"] });
  const [caution] = await checkCautions(send, { version: "3.3.3", database: undefined });
  expect(caution?.text).toBe("This server is CouchDB 3.3.3. The provider has been tested with CouchDB 3.4 and 3.5.");
});

test("each cause of an empty tree is told apart", async () => {
  expect(await cautions({ databases: ["_users"] })).toEqual(["no-databases"]);
  expect(await cautions({ databases: NO_ADMIN() })).toEqual(["databases-not-listed"]);
  expect(await cautions({ database: NOT_ALLOWED() }, { database: "a" })).toEqual(["database-not-readable"]);
  const gone = refused(404, "not_found", "Database does not exist.");
  expect(await cautions({ database: gone }, { database: "a" })).toEqual(["database-not-found"]);
});

test("a node in maintenance mode is said, and asked nothing it would refuse", async () => {
  const up = new Status(404, { status: "maintenance_mode" });
  const down = refused(500, "nodedown", "progress not possible");
  expect(await cautions({ up, databases: down })).toEqual(["maintenance-mode"]);
  expect(await cautions({ up, database: down }, { database: "a", version: "3.3.3" })).toEqual([
    ...["version-not-tested", "maintenance-mode"],
  ]);
});

test("a node that only asks to be left out of the balancing is said beside another caution", async () => {
  const up = new Status(404, { status: "nolb" });
  expect(await cautions({ up, databases: [] })).toEqual(["not-balanced", "no-databases"]);
});

test("another failure is one", async () => {
  const broken = refused(500, "error", "broken");
  await expect(cautions({ databases: broken })).rejects.toMatchObject({ kind: "database" });
  await expect(cautions({ database: broken }, { database: "a" })).rejects.toMatchObject({ kind: "database" });
});
