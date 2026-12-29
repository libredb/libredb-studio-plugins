/**
 * The checks on the scripted server, run once under Bun and once under Node.js. What passes here says nothing about
 * Databricks: the server is this package's own, written from Databricks' documentation.
 *
 * Its one argument is a JSON file that databricks-live.ts writes, with the built provider's path, the server's port and
 * the connection. The published bundle reaches Databricks' hosts alone, so what is loaded here is the same source
 * with another origin.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Loose } from "./calls";

// Named with its ending, as Node.js needs it.
const { checks, context, open, refusal, run, runtime } = (await import(
  new URL("./calls.ts", import.meta.url).href
)) as typeof import("./calls");
const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Loose;
const { databricksProviderImpl } = (await import(pathToFileURL(input.provider).href)) as Loose;
const impl = databricksProviderImpl({ origin: { scheme: "http", host: "127.0.0.1", port: input.port } });
const { check, counted } = checks();
const names = (list: Loose[]) => list.map(({ name }) => name);
const SALES = ["main", "sales"];

console.log(`\n${runtime}, on the scripted server; says nothing about Databricks`);
for (const [who, connection] of Object.entries(input.connections as Record<string, object>)) {
  console.log(who);
  // oxlint-disable-next-line no-await-in-loop -- one sign-in after the other.
  await onServer(connection);
}
console.log(`${runtime}: ${counted.passed} passed, ${counted.failed} failed`);
process.exitCode = counted.failed === 0 ? 0 : 1;

async function onServer(connection: object): Promise<void> {
  const { handle, serverVersion } = await open(impl, connection);
  const tree = (request: object) => impl.objects.tree(handle, request, context());
  await check("the open names the version", async () => serverVersion, "Databricks SQL 2026.35 (CHANNEL_NAME_CURRENT)");
  await check(
    "health leaves a stopped warehouse stopped",
    async () => (await impl.health(handle, context())).description,
    "Stopped. The first statement starts it.",
  );
  await check(
    "Test Connection says what starts it",
    async () => (await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => id),
    ["starts-warehouse"],
  );
  await check("the catalogs", async () => names((await tree({ action: "containers" })).containers), ["main"]);
  await check("the counts", async () => (await tree({ action: "count", container: SALES })).counts.table, { count: 1 });
  await check(
    "a table's columns",
    async () => names((await tree({ action: "describe", path: [...SALES, "orders"], kind: "table" })).detail.columns),
    ["id"],
  );
  await check(
    "rows over two parts, a number beyond a double as its text",
    async () => (await run(impl, handle, "SELECT n FROM orders;")).rows,
    [[1], [2], ["9007199254740993"]],
  );
  await check(
    "a failure is the server's words",
    async () => (await refusal(run(impl, handle, "SELECT * FROM nosuch"))).includes("nosuch"),
    true,
  );
  await check(
    "a cancel stops the statement",
    async () => {
      const running = refusal(run(impl, handle, "SELECT long", { runId: "long" }));
      await new Promise((done) => setTimeout(done, 300));
      const { cancelled } = await impl.console.cancel(handle, { runId: "long" }, context());
      return [cancelled, (await running).startsWith("The statement was cancelled.")];
    },
    [true, true],
  );
  await check(
    "a time that runs out stops the statement",
    async () => {
      const { handle: hurried } = await open(impl, connection, { statementTimeoutMs: 500 });
      const said = await refusal(run(impl, hurried, "SELECT long"));
      await impl.close(hurried, context());
      return said.includes("query timeout");
    },
    true,
  );
  await check(
    "a read-only connection refuses a write and runs a read",
    async () => {
      const { handle: reader } = await open(impl, connection, { refuseWrites: true });
      const said = await refusal(run(impl, reader, "DROP TABLE orders"));
      const { rows } = await run(impl, reader, "SELECT n FROM orders");
      await impl.close(reader, context());
      return [said.endsWith("Nothing was sent."), rows.length];
    },
    [true, 3],
  );
  await impl.close(handle, context());
}
