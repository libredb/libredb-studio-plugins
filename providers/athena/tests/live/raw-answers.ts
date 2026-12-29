/**
 * What the server answers before the package reads it, one line each and nothing judged: the kind of each statement and
 * its first row as it came, the codes of its refusals, whether one token makes one statement, how a stop goes on, and
 * what all of it scanned. The package's messages leave these out, and each was only read in AWS's documentation.
 *
 * Its one argument is the JSON file of live-checks.ts. athena-live.ts prints its lines without addresses, accounts and keys.
 */
import { readFileSync } from "node:fs";
import { sigV4Signer } from "@libredb/provider-sdk/net";

type Json = Readonly<Record<string, unknown>>;
interface Reply {
  readonly status: number;
  readonly errorType: string | null;
  readonly body: Json;
}

const { port } = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as { port?: number };
const env = (name: string) => process.env[name] ?? "";
const onAws = port === undefined;
const host = onAws ? env("ATHENA_HOST") : `127.0.0.1:${port}`;
const workgroup = onAws ? env("ATHENA_WORKGROUP") : "primary";
const location = onAws ? env("ATHENA_OUTPUT_LOCATION") : "s3://results/";
const accessKeyId = onAws ? env("ATHENA_ACCESS_KEY_ID") : "EXAMPLEKEYID";
const secretAccessKey = onAws ? env("ATHENA_SECRET_ACCESS_KEY") : "example-secret-key";
const sessionToken = onAws ? env("ATHENA_SESSION_TOKEN") : "";
const region = /athena(?:-fips)?\.([a-z0-9-]+)\./.exec(host)?.[1] ?? "us-east-1";
const POLLS = 120;
const POLL_MS = 500;

function say(what: string, answer: unknown): void {
  console.log(`     ${what}: ${JSON.stringify(answer)}`);
}

async function ask(operation: string, request: Json, secret = secretAccessKey, keyId = accessKeyId): Promise<Reply> {
  const credentials = { accessKeyId: keyId, secretAccessKey: secret, ...(sessionToken === "" ? {} : { sessionToken }) };
  const signer = sigV4Signer({ credentials, region, service: "athena", clock: () => new Date() });
  const body = JSON.stringify(request);
  const headers = { "content-type": "application/x-amz-json-1.1", "x-amz-target": `AmazonAthena.${operation}` };
  const signed = signer.sign({ method: "POST", host, path: "/", query: "", headers, body });
  const response = await fetch(`${onAws ? "https" : "http"}://${host}/`, {
    method: "POST",
    headers: { ...headers, ...signed },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const errorType = response.headers.get("x-amzn-errortype");
  return { status: response.status, errorType, body: (await response.json()) as Json };
}

const start = (statement: string, token: string) =>
  ask("StartQueryExecution", {
    QueryString: statement,
    ClientRequestToken: token,
    WorkGroup: workgroup,
    ...(location === "" ? {} : { ResultConfiguration: { OutputLocation: location } }),
  });

let scanned = 0;

/** Asks after a statement until it has ended, and counts what it scanned. */
async function ended(id: unknown): Promise<Json> {
  for (let poll = 0; poll < POLLS; poll += 1) {
    // oxlint-disable-next-line no-await-in-loop -- a statement is asked after until it has ended.
    const { body } = await ask("GetQueryExecution", { QueryExecutionId: id });
    const execution = body.QueryExecution as Json;
    if (!["QUEUED", "RUNNING"].includes(String((execution.Status as Json).State))) {
      scanned += Number((execution.Statistics as Json | undefined)?.DataScannedInBytes ?? 0);
      return execution;
    }
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`A statement had not ended after ${(POLLS * POLL_MS) / 1_000} seconds`);
}

/** A statement's kind, its end, and the first two rows of its result as they came. */
async function read(statement: string): Promise<void> {
  const started = await start(statement, crypto.randomUUID());
  if (started.status !== 200) return say(statement, started);
  const id = started.body.QueryExecutionId;
  const { StatementType, SubstatementType, Status } = await ended(id);
  const { status, errorType, body } = await ask("GetQueryResults", { QueryExecutionId: id, MaxResults: 2 });
  const { Rows, ResultSetMetadata } = (body.ResultSet ?? {}) as Json;
  const rows = status === 200 ? { Rows, ResultSetMetadata } : { status, errorType, body };
  return say(statement, { StatementType, SubstatementType, Status, ...rows });
}

console.log("\nThe answers as they came");
const group = await ask("GetWorkGroup", { WorkGroup: workgroup });
const { Configuration } = (group.body.WorkGroup ?? {}) as Json;
if (onAws && !((Configuration as Json | undefined)?.BytesScannedCutoffPerQuery as number)) {
  throw new Error("The workgroup has no scan limit this key can read, so no statement is sent");
}
for (const statement of [
  "SELECT 'x' AS x",
  "SELECT 1 AS a, 2 AS a, 3",
  // Whether the row of the names spells them as ColumnInfo does.
  'SELECT 1 AS Bar, 2 AS "Foo Bar"',
  // Two columns where a backslash in quotes is a character, an error where it is an escape.
  "SELECT '\\' AS a, ' ; ' AS b -- '",
  "VALUES (1, 'a')",
  "EXPLAIN SELECT 1",
  "EXPLAIN ANALYZE SELECT 1",
  "SHOW DATABASES",
  "SELECT nosuch",
  "SELECT FROM",
]) {
  // oxlint-disable-next-line no-await-in-loop -- one statement at a time, so the lines keep their order.
  await read(statement);
}

const token = crypto.randomUUID();
const first = await start("SELECT 1 AS one", token);
const again = await start("SELECT 1 AS one", token);
say("one token sent twice names one statement", first.body.QueryExecutionId === again.body.QueryExecutionId);
for (const id of new Set([first.body.QueryExecutionId, again.body.QueryExecutionId])) {
  // oxlint-disable-next-line no-await-in-loop -- each is asked after until it has ended.
  await ended(id);
}
say("the token with another text", await start("SELECT 2 AS two", token));

const LONG =
  "SELECT count(*) FROM UNNEST(sequence(1, 9000)) a(x), UNNEST(sequence(1, 9000)) b(y), UNNEST(sequence(1, 9000)) c(z)";
const long = (await start(LONG, crypto.randomUUID())).body.QueryExecutionId;
await Bun.sleep(2_000);
const stopped = performance.now();
say("the answer to a stop", await ask("StopQueryExecution", { QueryExecutionId: long }));
const { Status, Statistics } = await ended(long);
say(`its end, ${Math.round(performance.now() - stopped)} ms later`, { Status, Statistics });
say("a stop of a statement that has ended", await ask("StopQueryExecution", { QueryExecutionId: long }));

say("a workgroup that is not there", await ask("GetWorkGroup", { WorkGroup: "nosuch" }));
say("another secret", await ask("GetWorkGroup", { WorkGroup: workgroup }, `${secretAccessKey}x`));
say("another key", await ask("GetWorkGroup", { WorkGroup: workgroup }, secretAccessKey, "AKIAIOSFODNN7EXAMPLE"));
say("bytes scanned in all", scanned);
