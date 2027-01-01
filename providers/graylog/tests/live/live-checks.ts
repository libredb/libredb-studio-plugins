/**
 * The live check's own checks: the package's built bundle against real servers, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (graylog-live.ts writes it) with the bundle's path, the servers' version, ports and
 * credentials, the phase the servers are in, and what they were filled with. It prints one line for each check, never a password, and
 * exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  /** With everything there, with an hour as the longest range of a search, or with the second index set gone. */
  readonly phase: "whole" | "short" | "red";
  readonly version: string;
  readonly main: number;
  readonly gate: number;
  readonly user: string;
  readonly lonely: string;
  readonly password: string;
  readonly token: string;
  readonly now: number;
  readonly crowded: number;
  readonly streams: Readonly<Record<"Shop" | "Bank" | "Private", string>>;
  readonly firstDay: number;
  readonly clients: Readonly<Record<string, readonly number[]>>;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.graylog;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  env: { get: () => undefined },
  socketEgress,
});

/** Opens a connection to one of the servers. */
async function open(port: number, fields: object = {}, rest: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "graylog",
    connectionId: "live",
    connection: { host: "127.0.0.1", port, user: input.user, password: input.password, ...fields },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
  return handle;
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

const tree = async (handle: Loose, request: object) => note(await impl.objects.tree(handle, request, context()));
const names = (items: Loose[]): string[] => items.map(({ name }) => name);

interface Read {
  readonly columns: string[];
  readonly rows: Record<string, unknown>[];
  readonly warnings: string[];
}

/** Runs a query and takes every row of its page. */
async function read(handle: Loose, statement: string, page?: object, runId?: string): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page: page ?? { unlimited: true }, runId }, context());
  const [result] = answer.results;
  const columns: string[] = names(result.columns);
  const cells: unknown[][] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 1_048_576, measure: () => 100 });
      columns.push(...names(batch.newColumns ?? []));
      cells.push(...batch.rows);
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const rows = cells.map((row) =>
    Object.fromEntries(columns.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
  );
  const warnings = [...(answer.warnings ?? []), ...(end?.warnings ?? [])].map((each: Loose) => each.message);
  if (rows.length < 100) note([rows, warnings]);
  return { columns, rows, warnings };
}

/** Reads a query to its end as Studio does: a page of `size` rows and one more, then the next. */
async function pages(handle: Loose, statement: string, size = 500): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  for (let more = true; more;) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows } = await read(handle, statement, { limit: size + 1, offset: all.length });
    more = rows.length > size;
    all.push(...rows.slice(0, size));
  }
  return all;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const sum = (numbers: readonly number[]): number => numbers.reduce((all, each) => all + each, 0);
const DAY = 86_400_000;
const RED = "The storage behind Graylog reports its state as red";

const handle = await open(input.main);

/** With everything there. */
async function whole(): Promise<void> {
  await check("health names the version, and the check has nothing to say", async () => {
    equal(note(await impl.health(handle, context())).description, `Graylog ${input.version}`);
    equal(note(await impl.testConnection.check(handle, context())).cautions, []);
  });

  await check("the tree lists the streams this sign-in may read, with their fields", async () => {
    const { objects } = await tree(handle, { action: "list", container: [], kind: "stream" });
    equal(
      objects.map(({ path, name }: Loose) => [path[0], name]),
      [
        [input.streams.Bank, "Bank"],
        ["000000000000000000000001", "Default Stream"],
        [input.streams.Shop, "Shop"],
      ],
    );
    equal((await tree(handle, { action: "count", container: [] })).counts, { stream: { count: 3 } });
    const { detail } = await tree(handle, { action: "describe", path: [input.streams.Shop], kind: "stream" });
    const types = Object.fromEntries(detail.columns.map(({ name, type }: Loose) => [name, type]));
    equal(
      ["time", "line", "source", "took_ms", "severity", "part"].map((name) => types[name]),
      ["date", "string", "string", "long", "string", "float"],
    );
    equal(Object.keys(types).slice(0, 2), ["time", "line"]);
    const { details } = await tree(handle, { action: "describeMany", container: [], kind: "stream" });
    equal(details.length, 3);
  });

  await check("a click's query and a generated one read their stream alone", async () => {
    for (const text of [functions.graylogTable([input.streams.Bank]), functions.graylogSelect([input.streams.Bank])]) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      const { rows } = await read(handle, text, { limit: 501, offset: 0 });
      must(rows.length >= 500, `${rows.length} rows`);
      must(
        rows.every(({ streams }) => (streams as string[]).includes(input.streams.Bank)),
        "a message of another stream",
      );
    }
  });

  await check("every page as Studio asks for it, both ways, each message once and in order", async () => {
    for (const direction of ["backward", "forward"]) {
      // oxlint-disable-next-line no-await-in-loop -- one direction after the other.
      const rows = await pages(handle, `# since=1h direction=${direction}\nsource:shop`);
      equal(
        rows.map(({ line }) => Number((line as string).slice(6))),
        Array.from({ length: 3_000 }, (_, at) => (direction === "forward" ? at : 2_999 - at)),
      );
    }
  });

  await check("2,500 messages at one millisecond, half of them in two index sets, both ways", async () => {
    const expected = Array.from({ length: 2_500 }, (_, at) => Array<string>(at % 2 === 0 ? 2 : 1).fill(`burst ${at}`))
      .flat()
      .toSorted();
    for (const direction of ["backward", "forward"]) {
      const statement = `# since=1d direction=${direction}\nsource:(twin OR single)`;
      /* oxlint-disable no-await-in-loop -- one read after the other. */
      const reads = [
        await pages(handle, statement),
        await pages(handle, statement, 77),
        (await read(handle, statement)).rows,
      ];
      /* oxlint-enable no-await-in-loop */
      for (const rows of reads) {
        const lines = rows.map(({ line }) => line as string);
        equal(lines.filter((line) => line.startsWith("burst")).toSorted(), expected);
        const edges = lines.filter((line) => line.startsWith("edge"));
        equal(
          edges,
          direction === "forward"
            ? ["edge -2", "edge -1", "edge 1", "edge 2"]
            : ["edge 2", "edge 1", "edge -1", "edge -2"],
        );
        equal(rows[2_000]?.time, iso(input.crowded));
      }
    }
  });

  await check("a range begins at its first millisecond and ends before its last", async () => {
    const at = (from: number, to: number) =>
      read(handle, `# from=${iso(input.crowded + from)} to=${iso(input.crowded + to)}\nsource:single`);
    equal(
      (await at(1, 2)).rows.map(({ line }) => line),
      ["edge 1"],
    );
    equal(
      (await at(-2, 0)).rows.map(({ line }) => line),
      ["edge -1", "edge -2"],
    );
    equal((await at(0, 1)).rows.length, 1_250);
  });

  await check("a limit says that more match, and only where more do", async () => {
    const cut = await read(handle, "# since=1h limit=500\nsource:shop", { limit: 501, offset: 0 });
    equal(cut.rows.length, 500);
    equal(cut.warnings, [
      "The first 500 messages are shown, as limit says, and more match. Raise limit, or leave it out to page through them.",
    ]);
    const all = await read(handle, "# since=1h limit=3000\nsource:shop");
    equal([all.rows.length, all.warnings], [3_000, []]);
  });

  await check("a query without a range says what it read, and an empty one where it looked", async () => {
    const { warnings } = await read(handle, "source:shop", { limit: 11, offset: 0 });
    must(warnings[0]?.startsWith("No range is written, so the last hour is read, from ") === true, String(warnings));
    const none = await read(handle, "# since=6h\nsource:none");
    equal(none.rows, []);
    must(
      none.warnings[0]?.startsWith("The server answers no matching message between ") === true,
      String(none.warnings),
    );
  });

  await check("a message is the text that was sent, and its fields are columns", async () => {
    const { columns, rows } = await read(handle, "# since=6h direction=forward\nsource:odd");
    equal(columns.slice(0, 2), ["time", "line"]);
    const lines = rows.map(({ line }) => line as string);
    equal(lines.length, 8);
    must(lines.includes("an \u001b[31merror\u001b[0m in \u001b[1mred\u001b[0m"), "the colours are gone");
    must(
      lines.includes("Exception in thread main\n\tat com.example.Main(Main.java:5)\n\tat java.base"),
      "a line break is gone",
    );
    must(lines.includes("bell \u0007 and tab\there"), "a control sign is gone");
    must(
      lines.some((line) => line.length === 200_000),
      "the long message is cut",
    );
    const [first = {}] = rows;
    equal([first["line (2)"], first["time (2)"], first.zip, first.part], ["own 0", "noon", "007", 1.5]);
    equal(String(first.big), "9007199254740993");
  });

  await check("signs of JSON and of an address stay inside the query", async () => {
    for (const text of ['"}]}', "&limit=5", "?a=b#c", "100%26", "$source$", "a\\\\b"]) {
      const quoted = text.replaceAll('"', '\\"');
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      equal((await read(handle, `# since=1h\nregion:"${quoted}"`)).rows, []);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal((await read(handle, `# since=1h limit=7\nsource:shop AND NOT region:"${quoted}"`)).rows.length, 7);
    }
  });

  const days = `from=${iso(input.firstDay)} to=${iso(input.firstDay + 12 * DAY)}`;
  const messagesOf = (client: unknown) => sum(input.clients[String(client)] ?? []);
  const clients = Object.keys(input.clients);

  await check(`the largest 50 of ${clients.length} groups over twelve indices are those that were sent`, async () => {
    const { rows, warnings } = await read(
      handle,
      `# ${days} groups=client metrics=count,avg:took_ms,max:took_ms limit=50\nsource:proxy`,
    );
    const counts = clients.map(messagesOf).toSorted((a, b) => b - a);
    equal(
      rows.map(({ count }) => count),
      counts.slice(0, 50),
    );
    equal(
      rows.map(({ client }) => messagesOf(client)),
      rows.map(({ count }) => count),
    );
    equal(
      rows.map((row) => row["avg:took_ms"]),
      rows.map((row) => row["max:took_ms"]),
    );
    equal(warnings, [
      `The 50 groups with the most messages are shown, of ${clients.length.toLocaleString("en-US")}. Raise limit to see more.`,
    ]);
  });

  await check("every group over twelve indices has the number that was sent", async () => {
    const { rows, warnings } = await read(handle, `# ${days} groups=client\nsource:proxy`);
    equal(
      Object.fromEntries(rows.map(({ client, count }) => [client, count]).toSorted()),
      Object.fromEntries(clients.map((client) => [client, messagesOf(client)]).toSorted()),
    );
    equal(warnings, []);
  });

  await check("a table by day has the numbers that were sent, or says that they can be too low", async () => {
    const few = "source:proxy AND client:/10\\.0\\.[0-2]\\..*/";
    const { columns, rows, warnings } = await read(handle, `# ${days} step=1d groups=client limit=20\n${few}`);
    equal(columns.length, 21);
    const some = clients.filter((client) => /^10\.0\.[0-2]\./.test(client));
    equal(warnings, [
      `The 20 groups with the most messages are shown, of ${some.length.toLocaleString("en-US")}. Raise limit to see more.`,
    ]);
    const largest = some.map(messagesOf).toSorted((a, b) => b - a);
    for (const [at, name] of columns.slice(1).entries()) {
      const client = JSON.parse(name.slice("{client=".length, -1)) as string;
      const sent = input.clients[client] ?? [];
      equal(messagesOf(client), largest[at]);
      for (const row of rows) {
        const day = (Date.parse(row.time as string) - input.firstDay) / DAY;
        // Before the first and behind the last day of a group there is no cell.
        equal([client, day, row[name] ?? 0], [client, day, sent[day]]);
      }
    }
    const all = await read(handle, `# ${days} step=1d groups=client limit=20\nsource:proxy`);
    must(
      all.warnings[0]?.startsWith("There are more than 768 groups here, so figures can be too low") === true,
      String(all.warnings),
    );
  });

  await check("figures over groups, over none and over time", async () => {
    const table = await read(
      handle,
      "# since=1h groups=severity,region metrics=count,min:took_ms,card:path,max:nosuch\nsource:shop",
    );
    equal(table.columns, ["severity", "region", "count", "min:took_ms", "card:path", "max:nosuch"]);
    equal(sum(table.rows.map(({ count }) => count as number)), 3_000);
    must(
      table.rows.some((row) => !("region" in row)) && table.rows.every((row) => !("max:nosuch" in row)),
      "a value is there that no message has",
    );
    const one = await read(handle, "# since=1h metrics=count,latest:path,percentile:took_ms:100\nsource:shop");
    equal(one.rows, [{ count: 3_000, "latest:path": "/api/3", "percentile:took_ms:100": 699 }]);
    const latest = await read(handle, "# since=1h groups=severity metrics=latest:message,latest:streams\nsource:shop");
    equal(
      latest.rows.map((row) => row["latest:message"]),
      ["order 2999", "order 2950"],
    );
    must(
      latest.rows.every((row) => Array.isArray(row["latest:streams"])),
      "a field of several values is no list",
    );
    const steps = await read(handle, "# since=1h step=5m groups=severity\nsource:shop");
    equal(steps.columns, ["time", '{severity="info"}', '{severity="error"}']);
    equal(sum(steps.rows.map((row) => (row['{severity="info"}'] as number | undefined) ?? 0)), 2_940);
    must(steps.rows.length >= 11 && steps.rows.length <= 13, `${steps.rows.length} steps`);
  });

  await check("the overview has the server's own figures", async () => {
    const { overview } = note(await impl.monitoring.panel(handle, { panel: "overview" }, context()));
    const figures = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
    equal([overview.version, overview.tableCount], [input.version, 3]);
    equal([figures.streams, figures.storage, figures.shards], [3, "green", 0]);
    must(figures.messages > 7_000, `${figures.messages} messages`);
  });

  await check("600 large messages come page by page, both ways", async () => {
    for (const direction of ["backward", "forward"]) {
      // oxlint-disable-next-line no-await-in-loop -- one direction after the other.
      const rows = await pages(handle, `# since=1d direction=${direction}\nsource:large`);
      equal(
        rows.map(({ line }) => Number((line as string).split(" ")[0])),
        Array.from({ length: 600 }, (_, at) => (direction === "forward" ? at : 599 - at)),
      );
    }
  });

  await check("a token signs in, and so does a user behind a gateway's path", async () => {
    for (const [port, fields] of [
      [input.main, { user: "", password: input.token }],
      [input.gate, { apiPath: "/logs" }],
      [input.gate, { apiPath: "/logs", user: "", password: input.token }],
    ] as const) {
      /* oxlint-disable no-await-in-loop -- one sign-in after the other. */
      const other = await open(port, fields);
      equal((await read(other, "# since=1h\nsource:bank")).rows.length, 80);
      await impl.close(other, context());
      /* oxlint-enable no-await-in-loop */
    }
  });

  await check("a wrong sign-in, another path, a redirect and a missing header are told apart", async () => {
    const wrong = "The server refused the user name, the password or the token. Check User and Password, or the token.";
    equal(await refusal(open(input.main, { password: "wrong-password" })), wrong);
    equal(await refusal(open(input.main, { user: "", password: "wrong-token" })), wrong);
    must((await refusal(open(input.main, { apiPath: "/other" }))).includes("Path prefix"), "the path is not named");
    must((await refusal(open(input.gate, { apiPath: "/moved" }))).includes("redirect"), "no redirect is named");
    const plain = await open(input.gate, { apiPath: "/plain" });
    equal(
      await refusal(read(plain, "# since=1h\n*")),
      "A gateway in front of Graylog takes out the header X-Requested-By, which Graylog asks for.",
    );
    await impl.close(plain, context());
  });

  await check("a stream of others is refused by its id, and a sign-in without a stream is told so", async () => {
    equal(
      await refusal(read(handle, `# since=1h streams=${input.streams.Private}\n*`)),
      `This sign-in may not read the stream ${input.streams.Private}.`,
    );
    equal((await read(handle, "# since=1h\nsource:secret")).rows.length, 1);
    const lonely = await open(input.main, { user: input.lonely });
    const none = "This sign-in may read no stream. Ask for a stream to be shared with it.";
    equal(await refusal(read(lonely, "# since=1h\n*")), none);
    equal(note(await impl.testConnection.check(lonely, context())).cautions, [{ id: "nothing-there", text: none }]);
    await impl.close(lonely, context());
  });

  await check("a mistake is told in one sentence, and one of the first line before anything is sent", async () => {
    // The older version names no reason where a search fails in every part of the storage.
    const untold = input.version.startsWith("6.") ? "The storage could not run this query" : undefined;
    for (const [text, said] of [
      ["# since=1h\nsource:(shop", "Graylog cannot read this query."],
      ["# since=1h metrics=avg:path\n*", "avg needs a field of numbers, and path is text in one of the indices."],
      ["# since=1h groups=message\n*", "Graylog cannot group by one of these fields"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one mistake after the other.
      const sentence = await refusal(read(handle, text));
      must(sentence.startsWith(said) || (untold !== undefined && sentence.startsWith(untold)), sentence);
    }
    equal(
      await refusal(read(handle, "# since=6x\n*")),
      "since takes a duration such as 90s, 6h, 1h30m or 7d, at most 3,650 days. Nothing was sent.",
    );
  });

  await check("a cancel ends its run at once", async () => {
    // Expressions over the long messages, each another one, take the server seconds.
    const words = Array.from({ length: 200 }, (_, at) => `message:/.*[a-m]{3}[0-9]{2}x.*${runtime.length}q${at}.*/`);
    const started = performance.now();
    const ended = refusal(read(handle, `# since=30d\n${words.join(" OR ")}`, undefined, "live-run")).catch(
      (error: Error) => error.message,
    );
    await new Promise((done) => setTimeout(done, 150));
    equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: true });
    equal(await ended, "The request was cancelled.");
    const ms = performance.now() - started;
    must(ms < 1_500, `the run took ${Math.round(ms)} ms to end`);
    equal(await impl.console.cancel(handle, { runId: "live-run" }, context()), { cancelled: false });
  });
}

/** With an hour as the longest range of a search. */
async function short(): Promise<void> {
  await check("a range longer than the server allows is refused, and the overview leaves its figure out", async () => {
    equal(
      await refusal(read(handle, "# since=2h\nsource:shop")),
      "Graylog is set to search a shorter range only. Write a shorter one in the first line.",
    );
    equal((await read(handle, "# since=1h limit=5\nsource:shop")).rows.length, 5);
    const { overview } = note(await impl.monitoring.panel(handle, { panel: "overview" }, context()));
    equal(
      overview.metrics.map(({ id }: Loose) => id),
      ["streams", "storage", "shards"],
    );
  });
}

/** With the second index set gone. */
async function red(): Promise<void> {
  const says = (warnings: readonly string[]) => warnings.filter((each) => each.startsWith(RED)).length;
  await check("a part of the storage that is gone is said on each page and with each table", async () => {
    const first = await read(handle, "# since=1d\nsource:(twin OR single)", { limit: 501, offset: 0 });
    const second = await read(handle, "# since=1d\nsource:(twin OR single)", { limit: 501, offset: 500 });
    equal([first.rows.length, says(first.warnings), second.rows.length, says(second.warnings)], [501, 1, 501, 1]);
    // The messages in both sets are answered from the one that is left.
    equal((await read(handle, "# since=1d\nsource:(twin OR single)")).rows.length, 2_504);
    for (const line of ["groups=source", "metrics=count", "step=1h"]) {
      // oxlint-disable-next-line no-await-in-loop -- one table after the other.
      equal(says((await read(handle, `# since=1d ${line}\n*`)).warnings), 1);
    }
    const gone = await read(handle, `# since=1d\nsource:none`);
    equal([gone.rows.length, gone.warnings.length, says(gone.warnings)], [0, 1, 1]);
  });

  await check("the check and the overview name the state", async () => {
    const { cautions } = note(await impl.testConnection.check(handle, context()));
    equal(
      cautions.map(({ id }: Loose) => id),
      ["storage-red"],
    );
    const { overview } = note(await impl.monitoring.panel(handle, { panel: "overview" }, context()));
    const figures = Object.fromEntries(overview.metrics.map(({ id, value }: Loose) => [id, value]));
    equal([figures.storage, figures.shards], ["red", 1]);
  });
}

await { whole, short, red }[input.phase]();

await check(`no password in anything that was answered or refused (${seen.length} answers)`, async () => {
  const everything = seen.join("\n");
  const basic = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const secrets = [
    input.password,
    input.token,
    basic(`${input.user}:${input.password}`),
    basic(`${input.token}:token`),
  ];
  const forms = secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]);
  equal(forms.filter((form) => everything.includes(form)).length, 0);
});

await impl.close(handle, context());
console.log(`Graylog ${input.version}, ${input.phase}, on ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
