/** A stop in every order: before a request, in it, between two pulls and after the end. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { number } from "../helpers/cells";
import { spreadsheetOf } from "../helpers/fake-google-sheets";
import { pull, refusalOf } from "../helpers/served";
import { openSession, type Session } from "../helpers/session";

let session: Session;
let hangs = true;
beforeEach(async () => {
  hangs = true;
  session = await openSession(
    spreadsheetOf({ id: 0, title: "Large", rows: 9_000, columns: 20, make: (row) => number(row) }),
  );
  session.google.instead = ({ ranges }) => (hangs && ranges.length > 0 ? "hang" : undefined);
});
afterEach(() => session.close());

const arrived = async (count: number) => {
  while (session.google.reads.length < count) await Bun.sleep(5);
};
const start = (options = {}) => refusalOf(session.execute({ sheet: "Large" }, { runId: "one", ...options }));

test("a cancel alone ends the request that is out at once", async () => {
  const run = start();
  await arrived(2);
  expect(await session.cancel("one")).toBe(true);
  expect((await run).kind).toBe("cancelled");
});

test("the caller's signal alone ends it", async () => {
  const caller = new AbortController();
  const run = start({ signal: caller.signal });
  await arrived(2);
  caller.abort();
  expect((await run).kind).toBe("cancelled");
});

test("the signal, then the cancel", async () => {
  const caller = new AbortController();
  const run = start({ signal: caller.signal });
  await arrived(2);
  caller.abort();
  await run;
  expect(await session.cancel("one")).toBe(true);
});

test("the cancel, then the signal", async () => {
  const caller = new AbortController();
  const run = start({ signal: caller.signal });
  await arrived(2);
  expect(await session.cancel("one")).toBe(true);
  caller.abort();
  expect((await run).kind).toBe("cancelled");
});

test("between two pulls it ends the next one, and nothing more is sent", async () => {
  hangs = false;
  const [result] = (await session.execute({ sheet: "Large" }, { runId: "one" })).results;
  await pull(result!);
  const sent = session.google.reads.length;
  expect(await session.cancel("one")).toBe(true);
  expect((await refusalOf(pull(result!))).kind).toBe("cancelled");
  await result!.close();
  expect(session.google.reads).toHaveLength(sent);
  expect(await session.cancel("one")).toBe(true);
});

test("a result that was closed has let go of its name", async () => {
  hangs = false;
  const [result] = (await session.execute({ sheet: "Large" }, { runId: "one" })).results;
  await result!.close();
  expect(await session.cancel("one")).toBe(false);
  expect((await session.read({ sheet: "Large", cells: "A1:A2", headerRow: 0 }, { runId: "one" })).rows).toHaveLength(2);
  expect(await session.cancel("one")).toBe(false);
});

test("a close ends what the tree is waiting for, though no caller stops it", async () => {
  const own = await openSession(
    spreadsheetOf({ id: 0, title: "Large", rows: 9, columns: 2, make: (row) => number(row) }),
  );
  own.google.instead = () => "hang";
  const columns = refusalOf(own.tree({ action: "describeMany", container: [], kind: "sheet" }));
  while (own.google.reads.length < 2) await Bun.sleep(5);
  await own.close();
  expect((await columns).message).toBe("The connection was closed.");
});

test("a run that was refused before anything was sent has let go of its name too", async () => {
  await refusalOf(session.execute({ sheet: "None" }, { runId: "one" }));
  expect(await session.cancel("one")).toBe(false);
});

test("a stop ends its own run and leaves another one and the tree alone", async () => {
  const [one, other] = [start(), refusalOf(session.execute({ sheet: "Large" }, { runId: "two" }))];
  await arrived(2);
  await session.cancel("one");
  await one;
  expect(await session.tree<{ objects: unknown[] }>({ action: "list", container: [], kind: "sheet" })).toMatchObject({
    objects: [{ name: "Large" }],
  });
  await session.cancel("two");
  expect((await other).kind).toBe("cancelled");
});
