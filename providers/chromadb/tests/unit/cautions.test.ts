/** Test Connection's cautions: what each says, and that a connection that lacks nothing has none. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { refused, scripted, Status } from "../helpers/scripted";

const READY = { healthcheck: { is_executor_ready: true }, databases: [{ name: "a" }] };
const cautions = async (
  replies: Parameters<typeof scripted>[0],
  { version = "1.x", database }: { version?: string; database?: string } = {},
) => (await checkCautions(scripted({ ...READY, ...replies }).send, { version, database })).map(({ id }) => id);

test("a server that lacks nothing has none", async () => {
  expect(await cautions({})).toEqual([]);
  expect(await cautions({ database: {} }, { database: "a" })).toEqual([]);
});

test("a version the tested releases do not state is said, with its own", async () => {
  const [caution] = await checkCautions(scripted(READY).send, { version: "2.0.0", database: undefined });
  expect(caution).toEqual({
    id: "version-not-tested",
    text: "This server states version 2.0.0. The provider has been tested with Chroma 1.0.0 and 1.5.9.",
  });
});

test("each cause of an empty tree is told apart, beside a server that is not ready", async () => {
  expect(await cautions({ databases: [] })).toEqual(["no-databases"]);
  const gone = refused(404, "NotFoundError", "Database [a] not found.");
  expect(await cautions({ database: gone }, { database: "a" })).toEqual(["database-not-found"]);
  const healthcheck = new Status(503, { is_executor_ready: false });
  expect(await cautions({ healthcheck, databases: [] })).toEqual(["not-ready", "no-databases"]);
});

test("another failure is one", async () => {
  const broken = refused(500, "InternalError", "broken");
  await expect(cautions({ databases: broken })).rejects.toMatchObject({ kind: "database" });
  await expect(cautions({ database: broken }, { database: "a" })).rejects.toMatchObject({ kind: "database" });
  // An empty 404 is no word of Chroma's.
  const other = refused(404, "", "");
  await expect(cautions({ database: other }, { database: "a" })).rejects.toMatchObject({ kind: "connection" });
});
