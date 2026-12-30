/**
 * The checks on the scripted server, run once under Bun and once under Node.js. What passes here says nothing about
 * Salesforce: the server is this package's own, written from Salesforce's documentation.
 *
 * Its one argument is a JSON file that salesforce-live.ts writes, with the built provider's path, the server's port
 * and the connection. The published bundle reaches a My Domain alone, so what is loaded here is the same source with
 * another origin.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Loose } from "./calls";

// Named with its ending, as Node.js needs it.
const { checks, context, open, refusal, run, runtime } = (await import(
  new URL("./calls.ts", import.meta.url).href
)) as typeof import("./calls");
const { provider, port, connection } = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Loose;
const { salesforceProviderImpl } = (await import(pathToFileURL(provider).href)) as Loose;
const impl = salesforceProviderImpl({ origin: { scheme: "http", host: "127.0.0.1", port } });
const { check, counted } = checks();
const names = (list: Loose[]) => list.map(({ name }) => name);

console.log(`\n${runtime}, on the scripted server; says nothing about Salesforce`);
const { handle, serverVersion } = await open(impl, connection);
const tree = (request: object) => impl.objects.tree(handle, request, context());
const calls = async (): Promise<number> =>
  (await impl.monitoring.panel(handle, { panel: "overview" }, context())).overview.metrics.find(
    ({ id }: Loose) => id === "calls-sent",
  ).value;

await check("the open names the version", async () => serverVersion, "Salesforce REST API 67.0");
await check(
  "health says what it proved",
  async () => (await impl.health(handle, context())).description,
  "The address answers and serves version 67.0. The sign-in is not part of this check.",
);
await check(
  "a wrong secret is told",
  () => refusal(open(impl, { ...connection, password: "wrong" })),
  "Salesforce refused the Consumer Secret.",
);
await check(
  "Test Connection says that the org's calls run low",
  async () =>
    names((await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => ({ name: id }))),
  ["calls-high"],
);
await check(
  "the numbers of the folders",
  async () => Object.values((await tree({ action: "count", container: [] })).counts).map(({ count }: Loose) => count),
  [2, 1, 0, 1],
);
await check(
  "the objects of a folder",
  async () => names((await tree({ action: "list", container: [], kind: "standard" })).objects),
  ["Account", "Contact"],
);
await check(
  "the columns of every object of a folder",
  async () => (await tree({ action: "describeMany", container: [], kind: "standard" })).details.length,
  2,
);
await check(
  "an object's source",
  async () =>
    (await impl.objects.source(handle, { path: ["Account"], kind: "standard" }, context())).parts[0].text.includes(
      '"label"',
    ),
  true,
);
await check(
  "a parent that is null, a child list and a number beyond a double",
  () =>
    run(impl, handle, "SELECT Name, Owner.Name, Big__c, (SELECT LastName FROM Contacts) FROM Account;").then(
      ({ columns, rows }) => ({ columns, rows }),
    ),
  {
    columns: ["Name", "Owner.Name", "Big__c", "Contacts"],
    rows: [
      ["one", null, "9223372036854775807", null],
      ["two", "Ann", 5, [{ LastName: "X" }]],
    ],
  },
);
await check(
  "five pages of one result cost two calls",
  async () => {
    const before = await calls();
    let rows = 0;
    for (const offset of [0, 50, 100, 150, 200]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after another.
      rows += (await run(impl, handle, "SELECT Id FROM Account", { limit: 50, offset })).rows.length;
    }
    return { rows, calls: (await calls()) - before };
  },
  { rows: 250, calls: 2 },
);
await check(
  "FOR VIEW is refused and costs nothing",
  async () => {
    const before = await calls();
    const said = await refusal(run(impl, handle, "SELECT Id FROM Account FOR VIEW"));
    return [said.includes("mark records as viewed"), (await calls()) - before];
  },
  [true, 0],
);
await check(
  "a failure is Salesforce's words without the statement",
  () => refusal(run(impl, handle, "SELECT Nmae FROM Account WHERE Name = 'Jane Doe'")),
  "No such column 'Nmae' on entity 'Account'.",
);
await check(
  "a stop ends the run and says what it leaves",
  async () => {
    const running = refusal(run(impl, handle, "SELECT Id FROM Slow__c", { runId: "slow" }));
    await new Promise((done) => setTimeout(done, 300));
    const { cancelled } = await impl.console.cancel(handle, { runId: "slow" }, context());
    return [cancelled, (await running).startsWith("Stopped. Salesforce was not told")];
  },
  [true, true],
);
await impl.close(handle, context());
await check(
  "nothing is sent behind the close",
  async () => (await refusal(run(impl, handle, "SELECT Id FROM Account"))) !== "answered",
  true,
);
console.log(`${runtime}: ${counted.passed} passed, ${counted.failed} failed`);
process.exitCode = counted.failed === 0 ? 0 : 1;
