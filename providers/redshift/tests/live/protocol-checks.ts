/** The wire protocol against PostgreSQL: redshift-live.ts runs it. It says nothing about Amazon Redshift. */
import {
  check,
  close,
  context,
  execute,
  finish,
  functions,
  holds,
  impl,
  input,
  type Loose,
  open,
  PULL,
  READ_ONLY,
  refusal,
  rows,
} from "./record";

const { port, certificate, password } = input as Loose;
const TLS = { mode: "verify-full", caCert: certificate };
const as = (user: string) => ({ host: "localhost", port, user, password, database: "dev" });
const scope = { scope: "a" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const { handle, ...told } = await open(as("hashed"), TLS);
const guarded = await open(as("hashed"), TLS, READ_ONLY);

/** How many statements of this check the server still runs that sleep. */
const sleeping = async (): Promise<number> =>
  Number(
    (
      await rows(
        handle,
        "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT pg_sleep%'",
      )
    )[0][0],
  );

await check("signs in with an MD5 answer over TLS, and tells that this is not Redshift", async () => {
  holds(told.engineUser === "hashed" && told.cautions[0].id === "not-redshift", told);
});
await check("signs in with the password as it is, over TLS", async () => {
  const clear = await open(as("clear"), TLS);
  holds((await rows(clear.handle, "SELECT 1"))[0][0] === 1, clear);
  await close(clear.handle);
});
await check(
  "refuses a wrong password, SASL, a missing database and an untrusted certificate by their kinds",
  async () => {
    const wrong = await refusal(open({ ...as("hashed"), password: "wrong" }, TLS));
    holds(wrong.kind === "authentication", wrong);
    const sasl = await refusal(open(as("scram"), TLS));
    holds(sasl.message.includes("SASL"), sasl);
    const missing = await refusal(open({ ...as("hashed"), database: "nope" }, TLS));
    holds(missing.kind === "config", missing);
    const untrusted = await refusal(open(as("hashed"), { mode: "verify-full" }));
    holds(untrusted.kind === "connection" && untrusted.message.includes("certificate"), untrusted);
  },
);
await check("reads the rows of a page alone, and the connection goes on", async () => {
  const read = await rows(handle, "SELECT n FROM generate_series(1, 100000) n", {
    page: { limit: 10, offset: 0 },
    ...scope,
  });
  holds(read.length === 10 && read[9][0] === 10, read.length);
  holds((await rows(handle, "SELECT 2", scope))[0][0] === 2, "the next statement");
});
await check("reads values as they are sent", async () => {
  const [row] = await rows(
    handle,
    "SELECT true, 9007199254740993::int8, 7::int2, 'NaN'::float8, 0.1::float8, 12345678901234567890.10::numeric(38,2), timestamp '2025-01-31 10:00:00.123456', null, '\u00e9\u{1f600}'::varchar(5), date '0001-01-01', '{\"a\":1.10}'::json",
  );
  const wanted = [
    true,
    "9007199254740993",
    7,
    "NaN",
    0.1,
    "12345678901234567890.10",
    "2025-01-31 10:00:00.123456",
    null,
    "\u00e9\u{1f600}",
    "0001-01-01",
    '{"a":1.10}',
  ];
  holds(JSON.stringify(row) === JSON.stringify(wanted), row);
});
await check("counts the rows a statement changed, and shows the server's notices", async () => {
  await execute(handle, "CREATE TEMP TABLE kept (a int)", scope);
  const inserted = await execute(handle, "INSERT INTO kept VALUES (1), (2), (3)", scope);
  holds(inserted.results[0].rowCount === 3, inserted.results[0].rowCount);
  const dropped = await execute(handle, "DROP TABLE IF EXISTS nope", scope);
  holds(dropped.warnings[0].message.includes("does not exist"), dropped.warnings);
  holds((await rows(handle, "  -- nothing\n", scope)).length === 0, "an empty text");
});
await check("states where a fault stands, and refuses two statements in one text", async () => {
  const fault = await refusal(execute(handle, "SELECT '\u{1f600}', nope"));
  holds(fault.sqlState === "42703", fault);
  const two = await refusal(execute(handle, "SELECT 1; SELECT 2"));
  holds(two.sqlState === "42601", two);
});
await check("stops a statement that runs, and its connection goes on", async () => {
  const running = refusal(execute(handle, "SELECT pg_sleep(60)", { runId: "r", ...scope }));
  await sleep(300);
  const started = performance.now();
  const { cancelled } = await impl.console.cancel(handle, { runId: "r" }, context());
  const refused = await running;
  holds(cancelled && refused.kind === "cancelled", refused);
  holds((await sleeping()) === 0, "the server still runs it");
  holds((await rows(handle, "SELECT count(*) FROM kept", scope))[0][0] === 3, "the session is another one");
  return `${Math.round(performance.now() - started)} ms`;
});
await check("stops a statement whose time is over", async () => {
  const refused = await refusal(execute(handle, "SELECT pg_sleep(60)", {}, AbortSignal.timeout(300)));
  holds(refused.kind === "timeout", refused);
  holds((await sleeping()) === 0, "the server still runs it");
});
await check("stops the rest of a result that is not read to its end", async () => {
  const { results } = await execute(handle, "SELECT repeat('x', 1000) FROM generate_series(1, 100000000)", {
    page: { unlimited: true },
    ...scope,
  });
  await results[0].next({ ...PULL, maxRows: 10 });
  const started = performance.now();
  await results[0].close();
  holds((await rows(handle, "SELECT 3", scope))[0][0] === 3, "the next statement");
  return `${Math.round(performance.now() - started)} ms`;
});
await check("reads a result of 1 GiB that is read slowly at first, in bounded memory", async () => {
  const { results } = await execute(handle, "SELECT repeat('x', 16384) FROM generate_series(1, 65536)", {
    page: { unlimited: true },
  });
  await sleep(1_000);
  let bytes = 0;
  let peak = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
    const batch = await results[0].next(PULL);
    for (const [cell] of batch.rows) bytes += cell.length;
    peak = Math.max(peak, process.memoryUsage().rss);
    if (batch.done) break;
  }
  await results[0].close();
  holds(bytes === 1024 * 1024 * 1024, bytes);
  holds(peak < 700 * 1_048_576, `${Math.round(peak / 1_048_576)} MiB`);
  return `${Math.round(peak / 1_048_576)} MiB of the process at most`;
});
await check("leaves a transaction to its user, and rolls it back where the scope ends", async () => {
  const tab = { scope: "t" };
  await execute(handle, "BEGIN", tab);
  await refusal(execute(handle, "SELECT nope", tab));
  const aborted = await refusal(execute(handle, "SELECT 1", tab));
  holds(aborted.sqlState === "25P02", aborted);
  const { openTransaction } = await impl.console.endScope(handle, tab, context());
  holds(openTransaction === "rolled-back", openTransaction);
});
await check("runs a read-only statement in a read-only transaction, and sends no write", async () => {
  const [[setting]] = await rows(guarded.handle, "SELECT current_setting('transaction_read_only')", scope);
  holds(setting === "on", setting);
  const refused = await refusal(execute(guarded.handle, "DELETE FROM kept", scope));
  holds(refused.outcome === "not-sent", refused);
  await refusal(execute(guarded.handle, "SELECT nope", scope));
  holds((await rows(guarded.handle, "SELECT 1", scope))[0][0] === 1, "the statement behind one that failed");
});
await check("ends a statement that streams data, and says why", async () => {
  const refused = await refusal(execute(handle, "COPY kept FROM STDIN", scope));
  holds(refused.message.startsWith("This statement streams data"), refused);
});
await check("refuses the next statement of a lost session once, and runs the one behind it", async () => {
  const tab = { scope: "lost" };
  await execute(handle, "SET application_name TO 'lost'", tab);
  await rows(handle, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'lost'");
  await sleep(200);
  const refused = await refusal(execute(handle, "SELECT 1", tab));
  holds(refused.outcome === "not-sent" && refused.message.startsWith("The server ended this session"), refused);
  holds((await rows(handle, "SELECT 1", tab))[0][0] === 1, "the statement behind it");
});
await check("asks for a plan that does not run the statement", async () => {
  const { statement } = functions.redshift.planStatement("redshift-text", "DELETE FROM pg_class", "analyze", {});
  holds((await rows(handle, statement)).length > 0, statement);
});
await check("answers health with one round trip", async () => {
  const { roundTripMs } = await impl.health(handle, context());
  holds(typeof roundTripMs === "number", roundTripMs);
});
await check("leaves no connection behind", async () => {
  await close(guarded.handle);
  await close(handle);
  const last = await open(as("hashed"), TLS);
  const [[count]] = await rows(
    last.handle,
    "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'LibreDB Studio'",
  );
  await close(last.handle);
  // The connection of the tree and the one the question runs on.
  holds(count === 2, count);
});
finish(password);
