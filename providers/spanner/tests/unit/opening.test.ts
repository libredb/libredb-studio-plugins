/** The open: the dialect it finds, what it asks, and that an open that fails leaves nothing behind. */
import { afterEach, expect, test } from "bun:test";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { OPENING_SENTENCES as S } from "../../src/opening";
import { spannerProviderImpl } from "../../src/provider";
import { type FakeSpanner, type Script, startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { emulatorAt, type Engine, openContext, refusalOf } from "../helpers/served";

afterEach(stopServers);

async function opening(script: Script, engine: Engine = "spanner") {
  const fake: FakeSpanner = await startSpanner(script);
  const answer = Promise.resolve(
    spannerProviderImpl().open(openContext({ engine, connection: emulatorAt(fake.port) })),
  );
  return { fake, answer };
}
const named = (name: string | null): Script => ({ answer: () => table({ option_value: "STRING" }, [[name]]) });

test("asks one question, in a session it gives back and in a read-only transaction", async () => {
  const { fake, answer } = await opening(named("GOOGLE_STANDARD_SQL"));
  const { handle } = await answer;
  expect(fake.received.map(({ name }) => name)).toEqual(["CreateSession", "ExecuteStreamingSql"]);
  expect(fake.received[1]?.request.transaction.single_use.read_only.strong).toBe(true);
  await spannerProviderImpl().close(handle, {} as never);
  expect(fake.sessions.size).toBe(0);
});

test.each([
  ["spanner", "POSTGRESQL", "config", S.isPostgres],
  ["spannerpg", "GOOGLE_STANDARD_SQL", "config", S.isGoogle],
  ["spanner", "OTHER", "connection", S.unknown],
  ["spanner", null, "connection", S.unknown],
] as const)("%s on a database of %s is refused, and no session is left", async (engine, dialect, kind, message) => {
  const { fake, answer } = await opening(named(dialect), engine);
  expect(await refusalOf(answer)).toEqual({ kind, message });
  expect(fake.sessions.size).toBe(0);
});

test("a missing right names the role that has it", async () => {
  const { answer } = await opening({ fate: () => ({ status: 7, details: "Denied on shop" }) });
  expect(await refusalOf(answer)).toEqual({ kind: "permission", message: `Denied on shop. ${S.roles}` });
});

test("a database that is not there is named", async () => {
  const { answer } = await opening({ fate: () => ({ status: 5, details: "Database not found: projects/x" }) });
  expect(await refusalOf(answer)).toEqual({
    kind: "connection",
    message: "There is no such database in this instance: shop.",
  });
});

test("without the host's egress service nothing is dialled", async () => {
  const fake = await startSpanner();
  const answer = spannerProviderImpl().open(openContext({ connection: emulatorAt(fake.port), egress: null }));
  expect(await refusalOf(Promise.resolve(answer))).toEqual({ kind: "config", message: NO_EGRESS_SERVICE });
  expect(fake.received).toEqual([]);
});
