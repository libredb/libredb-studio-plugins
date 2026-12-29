/** The open's question, health, the overview and the cautions of Test Connection. */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { readConnectionOptions } from "../../src/connection-options";
import { openServer, readHealth, readOverview } from "../../src/monitoring";
import { connected, failureOf } from "../helpers/client";
import { TOKEN } from "../helpers/credentials";
import { type Handler, page, reason } from "../helpers/pulsar-server";

const TOPICS = { "acme/shop/orders": {} };
const REFUSED = reason(401, "MARKER");
const over = (answers: Readonly<Record<string, Handler>> = {}) => connected({ topics: TOPICS, answers });

describe("an open", () => {
  test("answers the version, or none where the user may not know it", async () => {
    const { reader, server } = await over();
    expect(await openServer(reader())).toBe("5.0.2");
    for (const answer of [REFUSED, { body: "MARKER" }, { body: "5.0.2<b>" }]) {
      server.answers.set("version", answer);
      // oxlint-disable-next-line no-await-in-loop -- one after another.
      expect(await openServer(reader())).toBeUndefined();
    }
  });

  test.each<[string, Handler, string]>([
    ["another word", { body: "OK, I am MARKER" }, "The server is no Pulsar broker or proxy. Check Host and Port."],
    [
      "a page",
      { headers: { "content-type": "text/html" }, body: "<html>" },
      "The server is no Pulsar broker or proxy. Check Host and Port.",
    ],
    ["a sign-in that is refused", page(401), "The server refused the sign-in: it is missing, wrong or has expired."],
    ["a broker that starts", page(503), "The server or its proxy cannot answer now."],
  ])("is refused for %s", async (_what, ready, sentence) => {
    const { reader } = await over({ ready });
    expect((await failureOf(openServer(reader()))).message).toBe(sentence);
  });

  test("whose version is refused as a sign-in is refused", async () => {
    const { reader } = await over({ version: page(401) });
    expect((await failureOf(openServer(reader()))).kind).toBe("authentication");
  });
});

test("health holds the version the open read, and one request", async () => {
  const { reader, server } = await over();
  const health = await readHealth(reader(), "5.0.2");
  expect(health).toMatchObject({ description: "Apache Pulsar 5.0.2", roundTripMs: expect.any(Number) });
  expect((await readHealth(reader(), undefined)).description).toBe("Apache Pulsar");
  expect(server.asked()).toEqual(["ready", "ready"]);
});

describe("the overview", () => {
  test("counts what the cluster has, and opens no topic", async () => {
    const { reader, server } = await over();
    expect(await readOverview(reader())).toEqual({
      version: "5.0.2",
      uptime: "not reported",
      maxConnections: 0,
      databaseSize: "not reported",
      tableCount: 0,
      indexCount: 0,
      metrics: [
        { id: "clusters", label: "Clusters", value: 1 },
        { id: "tenants", label: "Tenants", value: 1 },
        { id: "brokers", label: "Brokers", value: 1 },
        { id: "leader", label: "Leading broker", value: "localhost:8080" },
      ],
    });
    expect(server.opened()).toEqual([]);
  });

  test("leaves out what the user may not know", async () => {
    const { reader, server } = await over();
    for (const name of ["version", "clusters", "tenants", "brokers", "leader"]) server.answers.set(name, REFUSED);
    expect(await readOverview(reader())).toMatchObject({ version: "not shown to this user", metrics: [] });
    server.answers.set("leader", { body: { brokerId: "a\u202eb" } });
    server.answers.set("clusters", { body: { a: 1 } });
    expect(await readOverview(reader())).toMatchObject({ metrics: [] });
  });
});

describe("the cautions", () => {
  const ALL = { password: TOKEN };
  const NAMED = { ...ALL, database: "acme", schema: "shop" };
  async function cautions(
    connection: Readonly<Record<string, string>>,
    answers: Readonly<Record<string, Handler>> = {},
    { version = "5.0.2", readOnly = false } = {},
  ) {
    const own = await over(answers);
    const options = readConnectionOptions({ connection: { host: "localhost", ...connection } as never });
    const found = await checkCautions(own.reader(), { options, version, readOnly });
    expect(own.server.opened()).toEqual([]);
    expect(JSON.stringify(found)).not.toContain("MARKER");
    return found;
  }
  const ids = async (...of: Parameters<typeof cautions>) => (await cautions(...of)).map(({ id }) => id);

  test("are none where everything is there", async () => {
    expect(await ids(ALL)).toEqual([]);
    expect(await ids(NAMED)).toEqual([]);
    for (const version of ["4.0.15", "4.2.0"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another.
      expect(await ids(ALL, {}, { version })).toEqual([]);
    }
  });

  test("name a version that was not tested", async () => {
    expect(await cautions(ALL, {}, { version: "4.1.3" })).toEqual([
      {
        id: "version-not-tested",
        text: "This server is Pulsar 4.1.3. The provider has been tested with 4.0.15, 4.2.6 and 5.0.2.",
      },
    ]);
  });

  test("tell of a connection without a sign-in", async () => {
    expect(await ids({})).toEqual(["no-sign-in-asked"]);
  });

  test.each<[string, Readonly<Record<string, string>>, string, string]>([
    ["tenants", ALL, "tenants", "tenants-not-listed"],
    ["namespaces", { ...ALL, database: "acme" }, "namespaces", "namespaces-not-listed"],
    ["topics", NAMED, "topics", "topics-not-listed"],
  ])("tell that %s may not be listed", async (_what, connection, request, id) => {
    expect(await ids(connection, { [request]: REFUSED })).toEqual([id]);
    expect(await ids(connection, { [request]: reason(403, "MARKER") })).toEqual([id]);
  });

  test("tell of a namespace or a tenant that is not there", async () => {
    expect(await ids({ ...ALL, database: "acme", schema: "MARKER" })).toEqual(["namespace-missing"]);
    expect(await ids({ ...ALL, database: "MARKER" })).toEqual(["namespace-missing"]);
  });

  test("tell who may read the settings, and what a read-only connection is without that right", async () => {
    const refused = { "subscription-expiry": reason(403, "MARKER") };
    const [text] = await cautions(NAMED, refused);
    expect(text).toEqual({
      id: "settings-not-read",
      text: "This user may not read the settings of topics, which a tenant administrator may, so each read of messages needs mayOpen in the request.",
    });
    expect((await cautions(NAMED, refused, { readOnly: true }))[0]?.text).toEndWith(
      "so this read-only connection reads no messages.",
    );
  });

  test("are no excuse for another failure", async () => {
    expect((await failureOf(cautions(ALL, { tenants: page(503) }))).kind).toBe("database");
    expect((await failureOf(cautions(NAMED, { "subscription-expiry": page(503) }))).kind).toBe("database");
  });
});
