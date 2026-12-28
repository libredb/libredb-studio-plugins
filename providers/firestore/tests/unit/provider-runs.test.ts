/**
 * The Firestore record's runs (spec 3.4, 8.1, 8.2): a statement under the run registry, so `console.cancel` stops it by
 * its run id and the run answers the registry's cancel; the transport's deadline, the open's statement timeout plus 5
 * seconds, over the connect probe, every statement and every surface read, fired through the fake seams and answered
 * with the timeout sentence; and the emulator's Explain sentence on the console path. Ported from Studio's
 * tests/unit/db/firestore/provider-runs.test.ts over the served record (tests/helpers/served.ts).
 */
import { describe, expect, test } from "bun:test";
import { ENV, SENTENCES } from "../../src/constants";
import { ERROR_SENTENCES } from "../../src/errors";
import { QueryCancelledError, RefusedBeforeSendError, TimeoutError } from "../../src/kinds";
import { type FakeFirestoreSeams, fakeSeams, jsonAnswer } from "../helpers/firestore-seams";
import {
  fireRequestDeadline,
  firestoreConnection,
  googleServer,
  HANG,
  PROVIDER_DOCS,
  requestsOf,
  type WireHandler,
  wire,
} from "../helpers/firestore-provider";
import { jsonAnswer as replayedJsonAnswer, scriptedTransport, UNRECORDED_ANSWER } from "../helpers/firestore-replay";
import { refusalOf, type ServedProvider, servedProvider } from "../helpers/served";

const TIME = "2026-10-12T00:00:00.000000Z";
const STATEMENT = 'db.collection("users").limit(1)';
const DEADLINE_MS = 1000 + 5000;
const TIMEOUT = `${ERROR_SENTENCES.timeout}.`;

function seamsOf(handler: WireHandler, env: Record<string, string> = {}): FakeFirestoreSeams {
  return fakeSeams({ env, answer: wire(handler) });
}

async function until(condition: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- polls one turn at a time until the condition holds.
  for (let turn = 0; turn < 200 && !condition(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(condition()).toBe(true);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function unconnected(seams: FakeFirestoreSeams, overrides: Record<string, string> = {}): ServedProvider {
  return servedProvider({ connection: firestoreConnection(overrides), queryTimeout: 1000 }, seams);
}

async function connected(seams: FakeFirestoreSeams, overrides: Record<string, string> = {}): Promise<ServedProvider> {
  const firestore = unconnected(seams, overrides);
  await firestore.connect();
  return firestore;
}

describe("cancel", () => {
  test("console.cancel stops a running statement by its run id and the run answers the cancel", async () => {
    const seams = seamsOf(googleServer(undefined, HANG));
    const firestore = await connected(seams);
    const running = firestore.query(STATEMENT, "q-1");
    await until(() => requestsOf(seams).length === 2);
    expect(await firestore.cancelQuery("q-1")).toBe(true);
    await expect(running).rejects.toBeInstanceOf(QueryCancelledError);
    await expect(running).rejects.toThrow("The query was cancelled.");
    expect(await firestore.cancelQuery("q-1")).toBe(false);
  });

  test("an id that names no run answers false", async () => {
    const firestore = await connected(seamsOf(googleServer(undefined, () => jsonAnswer([]))));
    expect(await firestore.cancelQuery("nothing-running")).toBe(false);
  });

  test("a finished run frees its id", async () => {
    const answer = [
      { document: { name: `${PROVIDER_DOCS}/users/a`, createTime: TIME }, readTime: TIME },
      { readTime: TIME, done: true },
    ];
    const firestore = await connected(seamsOf(googleServer(undefined, () => jsonAnswer(answer))));
    expect((await firestore.query(STATEMENT, "q-2")).rowCount).toBe(1);
    expect((await firestore.query(STATEMENT, "q-2")).rowCount).toBe(1);
  });
});

describe("the transport's deadline", () => {
  test("every request is bounded by the open's statement timeout plus 5 seconds", async () => {
    const seams = seamsOf(googleServer(undefined, () => jsonAnswer({ collectionIds: ["users"] })));
    const firestore = await connected(seams);
    await firestore.countObjects([]);
    expect(seams.deadlines.filter((deadline) => deadline.ms === DEADLINE_MS)).toHaveLength(requestsOf(seams).length);
  });

  test("a statement past the deadline answers the package's TimeoutError", async () => {
    const seams = seamsOf(googleServer(undefined, HANG));
    const firestore = await connected(seams);
    const running = firestore.query(STATEMENT, "q-3");
    await until(() => requestsOf(seams).length === 2);
    fireRequestDeadline(seams, DEADLINE_MS);
    await expect(running).rejects.toBeInstanceOf(TimeoutError);
    await expect(running).rejects.toThrow(TIMEOUT);
    // The run ended, so its id is free again.
    expect(await firestore.cancelQuery("q-3")).toBe(false);
  });

  test("the Keys panel and the Source tab answer the deadline too", async () => {
    const seams = seamsOf(googleServer(undefined, HANG));
    const firestore = await connected(seams);
    const page = firestore.scanKeysPage({ cursor: "0", count: 10, level: true });
    await until(() => requestsOf(seams).length === 2);
    fireRequestDeadline(seams, DEADLINE_MS);
    await expect(page).rejects.toBeInstanceOf(TimeoutError);
    const source = firestore.readObjectSource(["users/alice"], "document");
    await until(() => requestsOf(seams).length === 3);
    fireRequestDeadline(seams, DEADLINE_MS);
    await expect(source).rejects.toBeInstanceOf(TimeoutError);
  });

  test("a connect probe past the deadline fails, closes its transport and keeps no session", async () => {
    const seams = seamsOf(HANG);
    const firestore = unconnected(seams);
    const connecting = firestore.connect();
    await until(() => requestsOf(seams).length === 1);
    fireRequestDeadline(seams, DEADLINE_MS);
    await expect(connecting).rejects.toBeInstanceOf(TimeoutError);
    await expect(connecting).rejects.toThrow(TIMEOUT);
    expect(firestore.isConnected()).toBe(false);
    expect(seams.lanesOf("api").map((lane) => lane.closed)).toEqual([1]);
  });

  test("a failure that is neither the deadline nor a cancel stays the transport's", async () => {
    const denied: WireHandler = () =>
      jsonAnswer({ error: { code: 403, status: "PERMISSION_DENIED", message: "denied" } }, 403);
    const firestore = await connected(seamsOf(googleServer(undefined, denied)));
    const failure = await firestore.query(STATEMENT, "q-4").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).not.toBeInstanceOf(TimeoutError);
    expect(failure).not.toBeInstanceOf(QueryCancelledError);
    expect((failure as Error).message).toContain("denied");
  });
});

describe("the emulator on the console path", () => {
  test(".explain() answers the emulator sentence before any query request (spec 4.3)", async () => {
    // The connect probe's id page answers an object; a query request, if one were sent, would answer a stream.
    const emulator: WireHandler = (request) =>
      request.path.endsWith(":runQuery") ? jsonAnswer([{ readTime: TIME }]) : jsonAnswer({});
    const seams = seamsOf(emulator, { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" });
    const firestore = await connected(seams, { password: "" });
    const before = requestsOf(seams).length;
    const explain = firestore.query('db.collection("users").explain()');
    await expect(explain).rejects.toBeInstanceOf(RefusedBeforeSendError);
    await expect(explain).rejects.toThrow(SENTENCES.emulatorExplain);
    expect(requestsOf(seams)).toHaveLength(before);
    expect(requestsOf(seams).every((request) => request.lane === "emulator")).toBe(true);
  });
});

const EMULATOR = "127.0.0.1:8080";
async function emulatorProvider(): Promise<ServedProvider> {
  const script = scriptedTransport((_lane, request) =>
    request.url.endsWith(":listCollectionIds") ? replayedJsonAnswer({}) : UNRECORDED_ANSWER,
  );
  const firestore = servedProvider(
    { connection: { database: "demo-libredb" }, queryTimeout: 30_000 },
    { createTransport: script.createTransport, env: fakeSeams({ env: { [ENV.emulatorHost]: EMULATOR } }).env },
  );
  await firestore.connect();
  return firestore;
}

describe("Explain on the emulator over a replayed transport", () => {
  test("Explain on the emulator is refused with the sentence that sends it to a Google project", async () => {
    const sentence = "The Firestore emulator does not run Query Explain; run Explain against a Google project";
    const firestore = await emulatorProvider();
    await expect(firestore.query('db.collection("users").explain()')).rejects.toThrow(sentence);
    await firestore.disconnect();
  });
});

/** The registry's two refusals, as the page shows them. */
const RUN_ID_SHAPE = 'queryId must be 1 to 128 characters of letters, digits, "_" and "-"';
const RUN_ID_IN_USE =
  "A run with this queryId is already running or waiting on this connection. Start the next run with a new queryId.";

describe("a statement refused before it is sent is told so (#220)", () => {
  test("a malformed run id, and one already running", async () => {
    const seams = seamsOf(googleServer(undefined, HANG));
    const firestore = await connected(seams);
    const refused = async (runId: string) => {
      const request = { statement: STATEMENT, page: { unlimited: true }, runId } as const;
      const run = firestore.record.console.execute(firestore.handle(), request, firestore.context());
      return refusalOf(await rejection(run));
    };
    const before = requestsOf(seams).length;
    expect(await refused("has space")).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: RUN_ID_SHAPE,
    });
    expect(requestsOf(seams)).toHaveLength(before);
    const running = rejection(firestore.query(STATEMENT, "q-dup"));
    await until(() => requestsOf(seams).length === before + 1);
    expect(await refused("q-dup")).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: RUN_ID_IN_USE,
    });
    expect(requestsOf(seams)).toHaveLength(before + 1);
    await firestore.cancelQuery("q-dup");
    await running;
  });

  test("a statement the console's parser or compiler refuses, with its place from 1 in UTF-16 code units", async () => {
    const seams = seamsOf(googleServer());
    const firestore = await connected(seams);
    const before = requestsOf(seams).length;
    // Each row: the statement, whether it is sent with plan, and the text before the fault.
    for (const [statement, plan, ahead] of [
      ["db.collection(", false, "db.collection("],
      ['\n  db.collection("\u{1F600}").add({})', false, '\n  db.collection("\u{1F600}").'],
      ['db.collection("users").limit(5000)', false, 'db.collection("users").limit('],
      ['db.collection("users").doc("a").get()', true, ""],
      ['// one user\ndb.doc("users/a").get()', true, "// one user\n"],
      ['db.collection("users").explain()', true, 'db.collection("users").'],
    ] as const) {
      const request = { statement, page: { unlimited: true }, ...(plan ? { plan } : {}) } as const;
      const run = firestore.record.console.execute(firestore.handle(), request, firestore.context());
      // oxlint-disable-next-line no-await-in-loop -- each statement is refused alone, in turn.
      const { message, ...stated } = refusalOf(await rejection(run));
      expect([statement, stated]).toEqual([
        statement,
        { kind: "refused-before-send", outcome: "not-sent", position: ahead.length + 1 },
      ]);
      expect(message).toMatch(/\(line \d+, column \d+: /);
    }
    expect(requestsOf(seams)).toHaveLength(before);
  });

  test("an Explain on the emulator", async () => {
    const seams = seamsOf(() => jsonAnswer({}), { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" });
    const firestore = await connected(seams, { password: "" });
    const before = requestsOf(seams).length;
    const run = firestore.record.console.execute(
      firestore.handle(),
      { statement: 'db.collection("users").explain()', page: { unlimited: true } },
      firestore.context(),
    );
    expect(refusalOf(await rejection(run))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: SENTENCES.emulatorExplain,
    });
    expect(requestsOf(seams)).toHaveLength(before);
  });
});
