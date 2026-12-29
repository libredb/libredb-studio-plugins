/** The overview: what a root user reads of both versions, what others do, and a figure that is not there. */
import { afterEach, describe, expect, test } from "bun:test";
import { browsed } from "../helpers/browsed";
import { VERSIONS } from "../helpers/captures";
import { begin, end, failed, int, record, Status, stopServers, whole } from "../helpers/fake-server";
import { callContext, impl, refusalOf, rejection, serve } from "../helpers/served";

afterEach(stopServers);

const overviewOf = async (session: Parameters<typeof impl.close>[0]) => {
  const answer = await impl.monitoring!.panel!(session, { panel: "overview" } as never, callContext());
  return (
    answer as unknown as {
      overview: { version: string; tableCount: number; metrics: { id: string; value: unknown }[] };
    }
  ).overview;
};

describe.each(VERSIONS)("the overview of %s", (version) => {
  test("is the server's figures and the tables of the database", async () => {
    const overview = await overviewOf((await browsed(version)).session);
    expect(overview).toMatchObject({ version, tableCount: 8, maxConnections: 0, databaseSize: "N/A" });
    expect(overview.metrics.map(({ id }) => id)).toEqual([
      "namespaces",
      "nodes",
      "users",
      "memory-used",
      "memory-allocated",
      "cpu",
      "load",
    ]);
    for (const { value } of overview.metrics) expect(value).toBeNumber();
  });

  test("tells another user who may read the server's figures", async () => {
    const overview = await overviewOf((await browsed(version, "database viewer")).session);
    expect(overview.tableCount).toBe(8);
    expect(overview.metrics).toEqual([
      { id: "server", label: "Server", value: "Only a root user may read it." },
    ] as never);
  });
});

test("a figure the server has not is left out, and without a database no table is counted", async () => {
  const { server, session } = await serve(() => whole(record({ system: record({ memory_usage: int(5) }) })), {
    fields: { database: undefined, schema: undefined },
  });
  const overview = await overviewOf(session);
  expect(overview.metrics.map(({ id }) => id)).toEqual(["namespaces", "nodes", "users", "memory-used"]);
  expect(server.received).toHaveLength(1);
});

test("a refused statement leaves its figure out, and a lost connection is an error", async () => {
  const refused = await serve(({ text }) =>
    text.startsWith("INFO") ? whole(record({})) : [begin(1), failed(0, "x"), end(1)],
  );
  expect((await overviewOf(refused.session)).tableCount).toBe(0);
  const lost = await serve(() => [new Status(14, "Connection dropped")]);
  expect(refusalOf(await rejection(overviewOf(lost.session))).kind).toBe("connection");
});

test("another panel is a call the manifest does not offer", async () => {
  const { session } = await serve(() => whole(int(1)));
  const answer = impl.monitoring!.panel!(session, { panel: "tables" } as never, callContext());
  await expect(answer).rejects.toThrow();
});
