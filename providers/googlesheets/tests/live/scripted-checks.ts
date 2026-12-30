/**
 * The checks on the scripted server, run once under Bun and once under Node.js. What passes here says nothing about
 * Google Sheets: the server is this package's own, written from Google's documentation.
 *
 * Its one argument is a JSON file that googlesheets-live.ts writes, with the built provider's path, the server's port
 * and the connection. The published bundle reaches Google's hosts alone, so what is loaded here is the same source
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
const { googleSheetsProviderImpl } = (await import(pathToFileURL(input.provider).href)) as Loose;
const origin = { scheme: "http", host: "127.0.0.1", port: input.port };
const impl = googleSheetsProviderImpl({ tokenOrigin: origin, apiOrigin: origin });
const { check, counted } = checks();

console.log(`\n${runtime}, on the scripted server; says nothing about Google Sheets`);
const { handle, serverVersion } = await open(impl, input.connection);
const tree = (request: object) => impl.objects.tree(handle, request, context());
await check("the open names the version", async () => serverVersion, "Google Sheets API v4");
await check(
  "Test Connection has nothing to say",
  async () => (await impl.testConnection.check(handle, context())).cautions,
  [],
);
await check("the counts", async () => (await tree({ action: "count", container: [] })).counts, {
  sheet: { count: 3 },
  table: { count: 1 },
  range: { count: 1 },
});
await check(
  "a hidden sheet says so",
  async () =>
    (await tree({ action: "list", container: [], kind: "sheet" })).objects.map(({ status }: Loose) => status ?? null),
  [null, null, "hidden"],
);
await check(
  "the sampled columns of a sheet",
  async () =>
    (await tree({ action: "describe", path: ["sheet:Orders"], kind: "sheet" })).detail.columns.map(
      ({ name, type }: Loose) => `${name} ${type}`,
    ),
  ["Date date", "Customer text", "Total mixed"],
);
await check("a sheet as a table", async () => (await run(impl, handle, { sheet: "Orders" })).rows, [
  ["2026-12-30", "Ada", 19.9],
  ["2026-12-31", "Bo", "#DIV/0!"],
]);
await check(
  "named columns, in the order asked",
  async () => (await run(impl, handle, { sheet: "Orders", columns: ["Customer", "Date"] })).rows[0],
  ["Ada", "2026-12-30"],
);
await check("a table", async () => (await run(impl, handle, { table: "Invoices" })).rows.length, 2);
await check(
  "a named range",
  async () => (await run(impl, handle, { range: "Rates" })).columns.map(({ name }: Loose) => name),
  ["C"],
);
await check(
  "a page behind another",
  async () => (await run(impl, handle, { sheet: "Large" }, { offset: 500 })).rows[0][0],
  501,
);
await check(
  "40 blocks, about 2,000,000 cells, and the rectangle that is left",
  async () => {
    const { rows, warnings } = await run(impl, handle, { sheet: "Large" }, { limit: null });
    const whole = rows.every(([first]: unknown[], at: number) => first === at + 1);
    return [rows.length, whole, warnings.length];
  },
  [79_960, true, 1],
);
await check(
  "a cancel stops a run",
  async () => {
    const running = refusal(run(impl, handle, { sheet: "Large", cells: "Y9:Y9" }, { runId: "long" }));
    await new Promise((done) => setTimeout(done, 300));
    const { cancelled } = await impl.console.cancel(handle, { runId: "long" }, context());
    return [cancelled, await running];
  },
  [true, "The request was cancelled."],
);
await check(
  "a used up quota says how long to wait",
  async () =>
    (await refusal(run(impl, handle, { sheet: "Large", cells: "X9:X9" }))).includes("used up for this minute"),
  true,
);
await impl.close(handle, context());
console.log(`${runtime}: ${counted.passed} passed, ${counted.failed} failed`);
process.exitCode = counted.failed === 0 ? 0 : 1;
