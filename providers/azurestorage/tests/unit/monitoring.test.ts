/** What opening tries, what it says where no service answers, and what health, the overview and Test Connection tell. */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import type { SignIn } from "../../src/connection-options";
import { AzureError } from "../../src/errors";
import { reach, readHealth, readOverview } from "../../src/monitoring";
import { readSas } from "../../src/sas";
import { answerOf, blobsOf, listOf, refusal, sending, tablesOf } from "../helpers/answers";
import { CAPTURES } from "../helpers/captures";
import { SAS, TOKEN } from "../helpers/credentials";

const AZURITE = { server: "Azurite-Blob/3.38.0" };
const list = (kind: "Containers" | "Queues", names: readonly string[] = [], next = "") =>
  answerOf(listOf(kind, names, next), { server: AZURITE.server });
const ACCOUNT = {
  containers: () => list("Containers", ["a", "b"]),
  tables: () => tablesOf(["t"]),
  queues: () => list("Queues"),
  accountInformation: () => answerOf("", CAPTURES.accountInformation.headers),
};
const nobody = () => new AzureError("connection", "Nobody there.");

describe("an open", () => {
  test("tries the smallest list of each service", async () => {
    const { send, sent } = sending(ACCOUNT);
    expect(await reach(send)).toEqual({ server: "Azurite 3.38.0", roundTripMs: expect.any(Number), missing: [] });
    expect(sent).toEqual([
      { row: "containers", count: 1 },
      { row: "tables", count: 1 },
      { row: "queues", count: 1 },
    ]);
  });

  test("needs one service that answers, and knows the others", async () => {
    const { send } = sending({ ...ACCOUNT, containers: () => refusal(403, "permission"), queues: nobody });
    expect(await reach(send)).toMatchObject({ server: "Azure Storage", missing: ["container", "queue"] });
  });

  test.each([
    [["container", "blobs", { container: "trial", count: 1 }], () => answerOf(blobsOf([]))],
    [["table", "entities", { table: "trial", count: 1 }], () => answerOf('{"value":[]}')],
    [["queue", "queue", { queue: "trial" }], () => answerOf("")],
  ] as const)("of one resource tries that one: %j", async ([kind, row, asked], answer) => {
    const { send, sent } = sending({ [row]: answer });
    expect(await reach(send, { kind, name: "trial" })).toMatchObject({ missing: [] });
    expect(sent).toEqual([{ row, ...asked } as never]);
  });

  test("is refused where another of the services answers in its place, as on a wrong port", async () => {
    const other = () => list("Queues", ["jobs"]);
    const sentence = "The server's answer is not one of Azure's blob service. Check Host and Port.";
    const whole = sending({ containers: other, tables: nobody, queues: nobody });
    await expect(reach(whole.send)).rejects.toThrow(sentence);
    await expect(reach(sending({ blobs: other }).send, { kind: "container", name: "jobs" })).rejects.toThrow(sentence);
  });

  test("where none answers says what tells most", async () => {
    const refused = (code: string, message: string) => () => new AzureError("permission", message, 403, code);
    const failing = (containers: () => AzureError, tables: () => AzureError, queues: () => AzureError) =>
      reach(sending({ containers, tables, queues }).send);
    const network = refused("AuthorizationFailure", "network or key");
    await expect(failing(network, network, refused("AuthenticationFailed", "key"))).rejects.toThrow(/^key$/);
    await expect(failing(nobody, refused("Other", "refused"), nobody)).rejects.toThrow("refused");
    await expect(failing(nobody, nobody, nobody)).rejects.toThrow("Nobody there.");
  });

  test("that is stopped fails, whatever another service answered", async () => {
    const { send } = sending({ ...ACCOUNT, tables: () => new AzureError("cancelled", "Stopped.") });
    await expect(reach(send)).rejects.toThrow("Stopped.");
  });
});

test("health is the round trip and the server by its own name, and none of the account", async () => {
  const { send } = sending(ACCOUNT);
  expect(await readHealth(send)).toEqual({
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: "Azurite 3.38.0",
    roundTripMs: expect.any(Number),
  });
  for (const server of ["Windows-Azure-Blob/1.0 Microsoft-HTTPAPI/2.0", "Azurite-Blob/3.38.0-x", ""]) {
    const other = sending({
      containers: () => answerOf(listOf("Containers", []), { server }),
      tables: nobody,
      queues: nobody,
    });
    // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its own.
    expect(await readHealth(other.send)).toMatchObject({ description: "Azure Storage" });
  }
});

describe("the overview", () => {
  const metrics = async (answers: Parameters<typeof sending>[0]) => {
    const { metrics: shown = [], ...rest } = await readOverview(sending(answers).send, "Azurite 3.38.0");
    return { shown: Object.fromEntries(shown.map(({ id, value }) => [id, value])), rest };
  };

  test("counts what the account has, and names its kind", async () => {
    const { shown, rest } = await metrics(ACCOUNT);
    expect(shown).toEqual({ containers: 2, tables: 1, queues: 0, kind: "StorageV2", sku: "Standard_RAGRS" });
    expect(rest).toEqual({
      version: "Azurite 3.38.0",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 1,
      indexCount: 0,
    });
  });

  test("says where a list goes on, and that folders are directories", async () => {
    const { shown, rest } = await metrics({
      ...ACCOUNT,
      containers: () => list("Containers", ["a", "b"], "b"),
      tables: () => tablesOf(["t", "u"], "u"),
      accountInformation: () => answerOf("", { "x-ms-is-hns-enabled": "true" }),
    });
    expect(shown).toEqual({ containers: "2 or more", tables: "2 or more", queues: 0, hierarchical: "yes" });
    expect(rest).toMatchObject({ tableCount: 2, tableCountSampledFrom: "the first 2 of them" });
  });

  test("leaves out what is refused, and fails where every list is", async () => {
    const no = () => refusal(403, "permission");
    const { shown, rest } = await metrics({ ...ACCOUNT, tables: no, accountInformation: no });
    expect(shown).toEqual({ containers: 2, queues: 0 });
    expect(rest).toMatchObject({ tableCount: 0, tableCountSampledFrom: "not told to this sign-in" });
    await expect(metrics({ ...ACCOUNT, containers: no, tables: no, queues: no })).rejects.toThrow("No.");
  });

  test("of a connection to one resource counts no other, and sends nothing", async () => {
    const { send, sent } = sending({});
    expect(await readOverview(send, "x", { kind: "table", name: "orders" })).toMatchObject({
      tableCount: 1,
      tableCountSampledFrom: "the one resource this connection is for",
      metrics: [],
    });
    expect(sent).toEqual([]);
  });
});

describe("Test Connection", () => {
  const NOW = Date.parse("2027-01-01T00:00:00Z");
  const sas = (text: string): SignIn => ({ method: "sas", sas: readSas(text, { kind: "container", name: "a" }) });
  const ids = (signIn: SignIn, missing: readonly "queue"[] = []) =>
    checkCautions(signIn, { missing }, NOW).map(({ id }) => id);

  test("says what each sign-in reaches, and nothing of one that reads alone", () => {
    expect(ids({ method: "key", key: Buffer.alloc(64) })).toEqual(["whole-account"]);
    expect(ids({ method: "token", token: TOKEN })).toEqual(["token-ends"]);
    const application = { authority: "a", tenantId: "t", clientId: "c", secret: "s" };
    expect(ids({ method: "application", ...application })).toEqual([]);
    expect(ids({ method: "application", ...application }, ["queue"])).toEqual(["service-refused"]);
  });

  test("reads a SAS for what it says, and a stored policy says nothing", () => {
    const signed = (more: string) => sas(`sv=2021-12-02&sr=c&sig=c2ln${more}`);
    expect(ids(signed("&sp=rl&se=2027-01-02T00:00:00Z"))).toEqual([]);
    expect(ids(signed("&sp=rl&se=2027-01-01T23:59:59Z"))).toEqual(["sas-ends"]);
    expect(ids(signed("&sp=rwl&se=2027-06-01"))).toEqual(["sas-writes"]);
    expect(ids(signed("&si=policy"))).toEqual([]);
    expect(ids(sas(SAS))).toEqual(/sp=rl&/.test(SAS) ? [] : ["sas-writes"]);
  });

  test("says it in the manifest's words", () => {
    const [caution] = checkCautions({ method: "token", token: TOKEN }, { missing: [] }, NOW);
    expect(caution?.text).toBe(
      "An access token works for about an hour. For a connection that stays, use an application.",
    );
  });
});
