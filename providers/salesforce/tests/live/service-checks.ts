/**
 * What only Salesforce can answer. It reads alone, with about 50 of the org's API calls, and creates nothing. Each
 * line is a sentence of its own: an answer is told by its keys, its types and its numbers, never by a value of a
 * record, an id or Salesforce's words.
 *
 * Its one argument is a JSON file that salesforce-live.ts writes: the built bundle, the address and the connection.
 * What the package would refuse or hide, such as a comment in a query or the keys of a token's answer, is asked for
 * by this file's own requests, with a token of its own.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Loose } from "./calls";

// Named with its ending, as Node.js needs it.
const { context, open, refusal, run } = (await import(
  new URL("./calls.ts", import.meta.url).href
)) as typeof import("./calls");
const { bundle, address, connection } = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Loose;
const { impl } = ((await import(pathToFileURL(bundle).href)) as Loose).default;
const API = "/services/data/v67.0";

let number = 0;
/** One question and what was found. One that failed is told as such, and the next is asked. */
async function ask(question: string, answer: () => Promise<string>): Promise<void> {
  number += 1;
  try {
    console.log(`${number}. ${question}: ${await answer()}`);
  } catch (error) {
    const { name, message } = error as Error;
    console.log(`${number}. ${question}: not answered (${name}, ${message.length} characters)`);
  }
}

interface Asked {
  readonly status: number;
  readonly ms: number;
  readonly bytes: number;
  readonly body: Loose;
  /** The org's used calls, where the answer says so. */
  readonly used: number | undefined;
}

/** A request of this file's own. It follows no redirect. */
async function request(path: string, init: RequestInit = {}): Promise<Asked> {
  const started = performance.now();
  const response = await fetch(`${address}${path}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(130_000),
    ...init,
  });
  const text = await response.text();
  const used = /(?:^|[;,\s])api-usage=(\d+)\//.exec(response.headers.get("sforce-limit-info") ?? "")?.[1];
  let body: Loose;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return {
    status: response.status,
    ms: Math.round(performance.now() - started),
    bytes: text.length,
    body,
    used: used === undefined ? undefined : Number(used),
  };
}

const signIn = (key: string, secret: string): Promise<Asked> =>
  request("/services/oauth2/token", {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

const kindOf = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return `list of ${value.length}`;
  return typeof value === "string" ? `text of ${value.length}` : typeof value;
};
/** The keys of an object with the kinds of their values. */
const shape = (value: Loose): string =>
  typeof value === "object" && value !== null
    ? Object.entries(value)
        .map(([key, each]) => `${key} ${kindOf(each)}`)
        .join(", ")
    : kindOf(value);

const { body: token } = await signIn(connection.user, connection.password);
await ask("Keys of the answer that holds the token", async () => shape(token));
if (typeof token?.access_token !== "string") throw new Error("There is no token, so nothing else can be asked");
await ask("Does it name the address that was entered as the instance's", async () =>
  String(token.instance_url).toLowerCase() === address ? "yes" : "no",
);
for (const [what, key, secret] of [
  ["secret", connection.user, "a-wrong-secret"],
  ["key", "a-wrong-key", connection.password],
]) {
  // oxlint-disable-next-line no-await-in-loop -- one question after another.
  await ask(`A wrong ${what}`, async () => {
    const { status, body } = await signIn(key, secret);
    return `${status}, ${/^[a-z_]{1,40}$/.test(body?.error) ? body.error : shape(body)}`;
  });
}

const authorization = `Bearer ${token.access_token}`;
const get = (path: string, headers: Record<string, string> = {}) =>
  request(path, { headers: { authorization, ...headers } });
const query = (statement: string) => get(`${API}/query/?q=${encodeURIComponent(statement)}`);
/** What an act raised the org's count by, with the one call that reads it afterwards taken off. */
async function raised(act: () => Promise<unknown>): Promise<string> {
  const before = (await get(`${API}/`)).used;
  await act();
  const after = (await get(`${API}/`)).used;
  return before === undefined || after === undefined ? "no count in the answers" : `${after - before - 1}`;
}

await ask("Calls counted for the versions and a token", () =>
  raised(async () => {
    await request("/services/data/");
    await signIn(connection.user, connection.password);
  }),
);

let names: string[] = [];
await ask("The list of objects", async () => {
  const { body, bytes, ms } = await get(`${API}/sobjects/`);
  const objects: Loose[] = body.sobjects;
  names = objects.filter(({ queryable }) => queryable).map(({ name }) => name);
  const related = objects.filter(({ associateEntityType }) => typeof associateEntityType === "string").length;
  return `${objects.length} objects, ${names.length} to query, ${related} name what they belong to, ${bytes} characters, ${ms} ms`;
});
await ask("The same list, if it changed since a minute ago", async () => {
  let status = 0;
  const since = new Date(Date.now() - 60_000).toUTCString();
  const count = await raised(async () => {
    ({ status } = await get(`${API}/sobjects/`, { "if-modified-since": since }));
  });
  return `${status}, counted ${count}`;
});
await ask("A composite of 25 descriptions", async () => {
  let answer: Asked | undefined;
  const parts = names.slice(0, 25).map((name, at) => ({
    method: "GET",
    url: `${API}/sobjects/${name}/describe/`,
    referenceId: `r${at}`,
  }));
  const count = await raised(async () => {
    answer = await request(`${API}/composite`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ allOrNone: false, compositeRequest: parts }),
    });
  });
  const { status, bytes, ms, body } = answer as Asked;
  return `${status}, ${body?.compositeResponse?.length} parts, counted ${count}, ${bytes} characters, ${ms} ms`;
});

for (const [what, statement] of [
  ["Every field of one user", "SELECT FIELDS(ALL) FROM User LIMIT 1"],
  ["A parent that is null", "SELECT Id, Manager.Name FROM User WHERE ManagerId = null LIMIT 1"],
  ["A child query", "SELECT Id, (SELECT Id FROM Contacts) FROM Account LIMIT 1"],
  ["An address", "SELECT Address FROM User LIMIT 1"],
  ["COUNT()", "SELECT COUNT() FROM User"],
  ["A group without a new name", "SELECT IsActive, COUNT(Id) FROM User GROUP BY IsActive"],
  ["A group with a new name", "SELECT IsActive a, COUNT(Id) n FROM User GROUP BY IsActive"],
  [
    "Every field of a metadata type",
    `SELECT FIELDS(ALL) FROM ${names.find((name) => name.endsWith("__mdt")) ?? "RecordType"} LIMIT 1`,
  ],
] as const) {
  // oxlint-disable-next-line no-await-in-loop -- one question after another.
  await ask(what, async () => {
    const { status, body } = await query(statement);
    return `${status}, ${shape(body)}; the first record: ${shape(body?.records?.[0])}`;
  });
}

const { handle } = await open(impl, connection);
await ask("Pages of 200 of a system object, by the package", async () => {
  const counts: number[] = [];
  for (const offset of [0, 200, 400]) {
    // oxlint-disable-next-line no-await-in-loop -- one page after another.
    counts.push((await run(impl, handle, "SELECT Id FROM FieldPermissions", { limit: 200, offset })).rows.length);
  }
  return `rows ${counts.join(", ")}`;
});
await ask("The address of the next records", async () => {
  const { body } = await get(`${API}/query/?q=${encodeURIComponent("SELECT Id FROM FieldPermissions")}`, {
    "sforce-query-options": "batchSize=200",
  });
  const next = body?.nextRecordsUrl;
  const isKnown =
    typeof next === "string" && /^\/services\/data\/v67\.0\/query\/[A-Za-z0-9]{15,60}-\d{1,9}$/.test(next);
  return `${body?.records?.length} records came, ${next === undefined ? "none is named" : isKnown ? "of the form the package reads" : `another form, ${kindOf(next)}`}`;
});
for (const clause of ["FOR VIEW", "UPDATE TRACKING"]) {
  // oxlint-disable-next-line no-await-in-loop -- one question after another.
  await ask(`${clause}, by the package`, async () =>
    (await refusal(run(impl, handle, `SELECT Id FROM User ${clause}`))).startsWith("Line 1, column 21")
      ? "refused before it was sent"
      : "different",
  );
}

const MARK = "Jane Made-Up Doe";
for (const [what, statement] of [
  ["a field that is not there", `SELECT Nope FROM User WHERE Name = '${MARK}'`],
  ["an object that is not there", `SELECT Id FROM Nope WHERE Name = '${MARK}'`],
  ["a word too much", `SELECT Id FROM User WHERE Name = '${MARK}' AND`],
  ["a value of another type", `SELECT Id FROM User WHERE CreatedDate = '${MARK}'`],
  ["an id that is none", `SELECT Id FROM User WHERE Id = '${MARK}'`],
  ["a value on a second line", `SELECT Id FROM User\nWHERE Name = '${MARK}' AND Nope = 1`],
  ["FIELDS(ALL) without a limit", "SELECT FIELDS(ALL) FROM User"],
] as const) {
  // oxlint-disable-next-line no-await-in-loop -- one question after another.
  await ask(`An error for ${what}`, async () => {
    const { status, body } = await query(statement);
    const [{ errorCode, message = "" } = {} as Loose] = Array.isArray(body) ? body : [];
    const place = /^ERROR at Row:\d+:Column:\d+$/m.test(message) ? "with a place" : "without a place";
    const shown = await refusal(run(impl, handle, statement));
    const left = [MARK, "Made-Up"].some((part) => shown.includes(part));
    const code = /^[A-Z_]{1,60}$/.test(errorCode) ? errorCode : "no code";
    return `${status} ${code}, ${place}, ${message.includes(MARK) ? "repeats the value" : "does not repeat the value"}, and the package ${left ? "SHOWS IT" : "does not show it"}`;
  });
}

for (const [what, statement] of [
  ["a comment with //", "SELECT Id FROM User LIMIT 1 // x"],
  ["a comment with --", "SELECT Id FROM User LIMIT 1 -- x"],
  ["a comment with /*", "SELECT Id FROM User /* x */ LIMIT 1"],
  ["a ; at the end", "SELECT Id FROM User LIMIT 1;"],
  ["a tab and a line break", "SELECT\tId\nFROM User LIMIT 1"],
  ['a text in "', 'SELECT Id FROM User WHERE Name = "x" LIMIT 1'],
] as const) {
  // oxlint-disable-next-line no-await-in-loop -- one question after another.
  await ask(`A query with ${what}`, async () => {
    const { status } = await query(statement);
    return status === 200 ? "taken" : `refused with ${status}`;
  });
}

await ask("A query that is stopped after a second", async () => {
  const slow = "SELECT Id FROM FieldPermissions WHERE Field LIKE '%a%z%' ORDER BY Field";
  const running = refusal(run(impl, handle, slow, { runId: "slow", limit: null }));
  await new Promise((done) => setTimeout(done, 1_000));
  const { cancelled } = await impl.console.cancel(handle, { runId: "slow" }, context());
  const said = await running;
  const { status, ms } = await query("SELECT Id FROM User LIMIT 1");
  const ended = said === "answered" ? "it had ended before" : "it was stopped";
  return `${ended} (${cancelled}), and another query answered ${status} after ${ms} ms`;
});
await ask("A token that is none", async () => {
  let status = 0;
  let code: unknown;
  const count = await raised(async () => {
    const answer = await get(`${API}/`, { authorization: `${authorization}x` });
    ({ status } = answer);
    code = answer.body?.[0]?.errorCode;
  });
  return `${status} ${code === "INVALID_SESSION_ID" ? "INVALID_SESSION_ID" : "with another code"}, counted ${count}`;
});
await impl.close(handle, context());
console.log("done");
