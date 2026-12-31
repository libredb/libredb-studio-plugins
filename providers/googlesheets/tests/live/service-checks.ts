/**
 * What only Google can answer, asked of a spreadsheet its owner prepared. It has not been run yet.
 *
 * It prints the number of each check, whether it was as the package assumes, and a sentence of its own. Of an answer it
 * shows the form alone: keys, types and lengths. It reads; the one write it tries is an empty one, which the read-only
 * scope has to refuse.
 *
 * Its one argument is a JSON file that googlesheets-live.ts writes: the built bundle, the connection and the choices.
 */
import { createPrivateKey, createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Loose } from "./calls";

const { checks, context, form, open, refusal, run } = (await import(
  new URL("./calls.ts", import.meta.url).href
)) as typeof import("./calls");
const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Loose;
const { check, counted } = checks(true);
const API = "https://sheets.googleapis.com/v4/spreadsheets";
const CELL = "effectiveValue(numberValue,stringValue,boolValue,errorValue(type)),effectiveFormat(numberFormat)";
const TITLE = "'It''s a test!'";

/** A token by the script's own request, so that what Google answers is seen before the package reads it. */
async function signIn(): Promise<{ answered: Loose; token: string }> {
  const key = JSON.parse(input.connection.password) as Loose;
  const now = Math.floor(Date.now() / 1_000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3_600,
  };
  const signed = `${part({ alg: "RS256", typ: "JWT", kid: key.private_key_id })}.${part(claims)}`;
  const signature = createSign("RSA-SHA256").update(signed).sign(createPrivateKey(key.private_key), "base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${signed}.${signature}`,
    }),
  });
  const answered = (await response.json()) as Loose;
  return { answered, token: String(answered.access_token) };
}

const { answered, token } = await signIn();
async function ask(id: string, query: readonly (readonly [string, string])[], init: RequestInit = {}) {
  const started = performance.now();
  const response = await fetch(`${API}/${id}?${new URLSearchParams(query.map((each) => [...each]))}`, {
    redirect: "manual",
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  const text = await response.text();
  let body: Loose;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return {
    status: response.status,
    body,
    bytes: text.length,
    ms: Math.round(performance.now() - started),
    waits: response.headers.has("retry-after"),
  };
}
const id = input.spreadsheetId as string;
const cells = (...ranges: string[]) =>
  ask(id, [
    ...ranges.map((range) => ["ranges", range] as const),
    ["fields", `sheets(properties(sheetId),data(startRow,startColumn,rowData(values(${CELL}))))`],
    ["prettyPrint", "false"],
  ]);
/** The words of Google's refusal that are names of its own: a status and a reason, in capitals. */
const reason = ({ status, body }: Loose): string =>
  [status, body?.error?.status, ...(body?.error?.details ?? []).map((detail: Loose) => detail?.reason)]
    .filter((each) => typeof each === "number" || /^[A-Z_]{2,60}$/.test(String(each)))
    .join(" ");
const note = (what: string, value: string) => console.log(`     ${what}: ${value}`);

note("1 the token's answer", form(answered));
await check("1 a token lives for an hour", async () => answered.expires_in > 3_000, true);

const typed = await cells(`${TITLE}!A1:Z13`);
note("2 the typed cells", form(typed.body));
const rowsOf = (answer: Loose, block = 0): Loose[] => answer.body?.sheets?.[0]?.data?.[block]?.rowData ?? [];
const types = (rowsOf(typed)[1]?.values ?? []).map((cell: Loose) => cell?.effectiveFormat?.numberFormat?.type ?? null);
await check("2 a date, a time, a price and a percent typed by hand carry their format", async () => types.slice(0, 4), [
  "DATE",
  "TIME",
  "CURRENCY",
  "PERCENT",
]);

const unknown = await ask("A".repeat(44), [["fields", "spreadsheetId"]]);
await check("3 an id nobody has", async () => reason(unknown), "404 NOT_FOUND");
if (input.unsharedId === undefined) note("3 a file that is not shared", "not run");
else {
  const unshared = await ask(input.unsharedId, [["fields", "spreadsheetId"]]);
  await check("3 a file that is not shared", async () => reason(unshared), "403 PERMISSION_DENIED");
}

const twice = await cells(`${TITLE}!A1:Z1`, `${TITLE}!A2:Z13`);
note("4 a header and its block", `${twice.body?.sheets?.[0]?.data?.length} parts, ${form(twice.body)}`);
const placed = await ask(id, [
  ["ranges", `${TITLE}!A20:B21`],
  ["fields", "namedRanges(name,range),sheets(data(startRow),tables(name,range))"],
]);
await check(
  "4 an answer with cells states the tables and the named ranges",
  async () => [placed.body?.sheets?.[0]?.tables?.length, placed.body?.namedRanges?.length],
  [1, 1],
);
const large = await cells("'Large'!A1:Y2000");
note("5 50,000 cells", `${large.bytes} characters in ${large.ms} ms, status ${large.status}`);
const beyond = await cells("'Large'!A999999:Y1000000");
note("6 rows past the grid", reason(beyond));

const { default: record } = (await import(pathToFileURL(input.bundle).href)) as Loose;
const { impl } = record;
const { handle } = await open(impl, input.connection);
const tree = (request: object) => impl.objects.tree(handle, request, context());
await check("7 the tree counts", async () => (await tree({ action: "count", container: [] })).counts, {
  sheet: { count: 3 },
  table: { count: 1 },
  range: { count: 1 },
});
for (const kind of ["sheet", "table", "range"]) {
  // oxlint-disable-next-line no-await-in-loop -- the reads of a minute are few: one after the other.
  await check(
    `7 the columns of each ${kind}`,
    async () => {
      const { details } = await tree({ action: "describeMany", container: [], kind });
      return details.length > 0;
    },
    true,
  );
}
await check(
  "7 a date typed by hand is shown as a date",
  async () => /^\d{4}-\d\d-\d\d$/.test(String((await run(impl, handle, { sheet: "It's a test!" })).rows[0][0])),
  true,
);
await check("7 a page", async () => (await run(impl, handle, { sheet: "Large", headerRow: 0 })).rows.length, 501);
await check(
  "7 Load more",
  async () => (await run(impl, handle, { sheet: "Large", headerRow: 0 }, { offset: 500 })).rows[0][0],
  12_501,
);
await check(
  "7 formulas",
  async () => (await run(impl, handle, { sheet: "Large", headerRow: 0, cells: "A1:A1", show: "formulas" })).rows[0][0],
  "=SEQUENCE(2000,25)",
);
await check(
  "7 a stop",
  async () => {
    const running = refusal(run(impl, handle, { sheet: "Large", headerRow: 0 }, { limit: null, runId: "stop" }));
    await new Promise((done) => setTimeout(done, 50));
    await impl.console.cancel(handle, { runId: "stop" }, context());
    return running;
  },
  "The request was cancelled.",
);
await impl.close(handle, context());

const write = await ask(`${id}/values:batchUpdate`, [], {
  method: "POST",
  body: JSON.stringify({ valueInputOption: "RAW", data: [] }),
});
await check("8 a write with this token is refused", async () => write.status, 403);

if (input.chartQuery === true) {
  const response = await fetch(
    `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:json&tq=select%20A%20limit%201`,
    {
      redirect: "manual",
      headers: { authorization: `Bearer ${token}` },
    },
  );
  note("9 the chart query address", `status ${response.status}, ${response.headers.get("content-type") ?? "no type"}`);
} else note("9 the chart query address", "not run");

if (input.quota === true) {
  let last: Loose;
  let reads = 0;
  while (reads < 61 && last?.status !== 429) {
    // oxlint-disable-next-line no-await-in-loop -- counted one by one.
    last = await ask(id, [["fields", "spreadsheetId"]]);
    reads += 1;
  }
  note("10 the reads of a minute", `${reason(last)} at read ${reads}, Retry-After ${last.waits}, ${form(last.body)}`);
} else note("10 the reads of a minute", "not run");

console.log(`on Google Sheets: ${counted.passed} as assumed, ${counted.failed} different`);
process.exitCode = counted.failed === 0 ? 0 : 1;
