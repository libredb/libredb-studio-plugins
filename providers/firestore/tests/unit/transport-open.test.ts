/** An answer whose documents are read as they are asked for, as the client opens it: its time, its lane and its failures. */
import { describe, expect, test } from "bun:test";
import type { TextAnswerInParts } from "@libredb/provider-sdk/net";
import { DEFAULT_DATABASE_ID, LIMITS } from "../../src/constants";
import { ERROR_SENTENCES, type ErrorContext } from "../../src/errors";
import type { GoogleCredentials } from "../../src/google/credentials";
import type { FirestoreTarget } from "../../src/names";
import { createFirestoreClient, type DocumentsRequest, FIRESTORE_TRANSPORT_SENTENCES } from "../../src/transport";
import { recordingEgress } from "../helpers/egress";
import { FIXED_NOW, fakeSeams, jsonAnswer, tokenAnswer } from "../helpers/firestore-seams";
import { inParts } from "../helpers/parts";

const target: FirestoreTarget = { projectId: "demo-p", databaseId: DEFAULT_DATABASE_ID };
const context: ErrorContext = { phase: "statement", credential: "authorized_user", target, surface: "console" };
const user: GoogleCredentials = {
  type: "authorized_user",
  clientId: "cid.apps.googleusercontent.com",
  clientSecret: "user-secret-value",
  refreshToken: "1//refresh-token-value",
};
const REQUEST: DocumentsRequest = {
  kind: "runQuery",
  parent: [],
  body: { structuredQuery: { from: [{ collectionId: "c" }], limit: 1 } },
} as unknown as DocumentsRequest;
const DEADLINE = 1_000 + LIMITS.deadlineGraceMs;

/** A client whose document answers are `answers`, one after the other, and whose tokens change with every request. */
function clientOf(answers: (() => Promise<TextAnswerInParts>)[], ttl = 3_600) {
  let issued = 0;
  const seams = fakeSeams({
    answer: (_request, lane) => (lane === "token" ? tokenAnswer(`token-${++issued}`, ttl) : jsonAnswer({ ok: true })),
  });
  const sockets: number[] = [];
  const createTransport: typeof seams.createTransport = (options, lane) => {
    const transport = seams.createTransport(options, lane);
    if (lane !== "api") return transport;
    sockets.push(options.maxSockets ?? 0);
    return { ...transport, requestInParts: () => answers.shift()!() };
  };
  const client = createFirestoreClient(
    target,
    { mode: "google", credentials: user },
    { ...seams, createTransport },
    { egress: recordingEgress(), queryTimeoutMs: 1_000 },
  );
  const open = (signal = new AbortController().signal) => client.open(REQUEST, { signal, context });
  return { client, seams, sockets, open };
}

/** An answer whose parts come once they are given. */
function givenParts() {
  const waiting: PromiseWithResolvers<Buffer | null>[] = [];
  const given: (Buffer | null)[] = [];
  let closed = 0;
  const answer: TextAnswerInParts = {
    status: 200,
    contentType: "application/json",
    retryAfter: null,
    read: () => {
      if (given.length > 0) return Promise.resolve(given.shift()!);
      waiting.push(Promise.withResolvers());
      return waiting.at(-1)!.promise;
    },
    rest: () => Promise.reject(new Error("not read whole")),
    close: () => {
      closed += 1;
    },
  };
  return {
    answer: async () => answer,
    closed: () => closed,
    give(...texts: (string | null)[]) {
      for (const text of texts) {
        const part = text === null ? null : Buffer.from(text);
        const next = waiting.shift();
        if (next === undefined) given.push(part);
        else next.resolve(part);
      }
    },
  };
}

async function settle(): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each turn must wait for the one before it.
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

const failureOf = async (call: Promise<unknown>): Promise<Error> =>
  call.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error as Error,
  );

describe("the time of an answer", () => {
  test("is what was waited for Firestore, and not what passes while nobody asks", async () => {
    const parts = givenParts();
    const { seams, open } = clientOf([parts.answer]);
    const answer = await open();
    const lastDeadline = () => seams.deadlines.at(-1)!.ms;
    // The others are the token's.
    expect(seams.deadlines.filter(({ ms }) => ms === DEADLINE)).toHaveLength(1);
    // A wait of two seconds.
    const first = answer.read();
    await settle();
    expect(lastDeadline()).toBe(DEADLINE);
    seams.setClock(FIXED_NOW + 2_000);
    parts.give("[1,");
    expect((await first).elements).toEqual([1]);
    // An hour in which nobody asks, and the next wait has what the first left.
    seams.setClock(FIXED_NOW + 3_600_000);
    const second = answer.read();
    await settle();
    expect(lastDeadline()).toBe(DEADLINE - 2_000);
    seams.fireDeadline(seams.deadlines.length - 1);
    const late = await failureOf(second);
    expect(late.message).toBe(`${ERROR_SENTENCES.timeout}.`);
    expect(await failureOf(answer.read())).toBe(late);
  });

  test("a deadline that fires between two waits ends nothing", async () => {
    const parts = givenParts();
    const { seams, open } = clientOf([parts.answer]);
    const answer = await open();
    const first = answer.read();
    await settle();
    parts.give("[1,");
    await first;
    for (const index of seams.deadlines.keys()) seams.fireDeadline(index);
    parts.give("2]", null);
    expect((await answer.read()).elements).toEqual([2]);
    expect((await answer.read()).done).toBe(true);
  });

  test("a wait that took all of it leaves the next one a moment, never none", async () => {
    const parts = givenParts();
    const { seams, open } = clientOf([parts.answer]);
    const answer = await open();
    const first = answer.read();
    await settle();
    seams.setClock(FIXED_NOW + 60_000);
    parts.give("[1,");
    await first;
    void answer.read().catch(() => undefined);
    await settle();
    expect(seams.deadlines.at(-1)?.ms).toBe(1);
    answer.close();
  });
});

describe("the lane of an answer", () => {
  test("has sockets of its own, so that answers that wait hold up no other request", async () => {
    const { sockets, open } = clientOf([givenParts().answer]);
    await open();
    expect(sockets).toEqual([8, 1_000]);
  });

  test("a newer token's lane takes over once the last answer of the older one was read or closed", async () => {
    const [first, second] = [givenParts(), givenParts()];
    const { client, seams, open } = clientOf([first.answer, second.answer], 1);
    const [one, two] = [await open(), await open()];
    const closed = () => seams.lanesOf("api").map((lane) => lane.closed);
    // The first answer's lane, its own transport and the documents', stays for it.
    expect(closed()).toEqual([0, 0, 0, 0]);
    one.close();
    one.close();
    expect(closed()).toEqual([1, 1, 0, 0]);
    second.give("[]", null);
    expect((await two.read()).done).toBe(true);
    client.close();
    expect(closed()).toEqual([1, 1, 1, 1]);
  });

  test("stays while another of its answers is read, however often one is closed", async () => {
    const [first, second, third] = [givenParts(), givenParts(), givenParts()];
    const { seams, open } = clientOf([first.answer, second.answer, third.answer]);
    const [one, two] = [await open(), await open()];
    seams.setClock(FIXED_NOW + 7_200_000);
    await open();
    one.close();
    one.close();
    expect(seams.lanesOf("api").map(({ closed }) => closed)).toEqual([0, 0, 0, 0]);
    two.close();
    expect(seams.lanesOf("api").map(({ closed }) => closed)).toEqual([1, 1, 0, 0]);
  });
});

describe("the failures of an answer", () => {
  test("a refusal is told in Google's words, and checked for the token the request carried", async () => {
    const refused = (message: string) => async () =>
      inParts(jsonAnswer({ error: { code: 400, status: "INVALID_ARGUMENT", message } }, 400));
    const { open } = clientOf([refused("a field is wrong"), refused("the token token-1 is wrong")]);
    expect((await failureOf(open())).message).toContain("a field is wrong");
    expect((await failureOf(open())).message).not.toContain("token-1");
  });

  test("one that has no answer to read leaves its lane", async () => {
    for (const answer of [
      () => Promise.reject(new Error("no socket")),
      async () => inParts(jsonAnswer({ error: { code: 400, status: "INVALID_ARGUMENT", message: "wrong" } }, 400)),
    ]) {
      const { client, seams, open } = clientOf([answer], 1);
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      await failureOf(open());
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await client.send({ kind: "database" }, { signal: new AbortController().signal, context });
      expect(seams.lanesOf("api").map(({ closed }) => closed)).toEqual([1, 1, 0]);
    }
  });

  test("a cancel ends the read that waits, and stays the reason after the client was closed", async () => {
    const parts = givenParts();
    const { client, open } = clientOf([parts.answer]);
    const caller = new AbortController();
    const answer = await open(caller.signal);
    const waiting = failureOf(answer.read());
    await settle();
    caller.abort();
    const cancelled = await waiting;
    client.close();
    expect(await failureOf(answer.read())).toBe(cancelled);
    expect(cancelled.message).not.toBe(`${ERROR_SENTENCES.timeout}.`);
  });

  test("a close of the client ends the answers that wait, and nothing is opened after it", async () => {
    const parts = givenParts();
    const { client, seams, open } = clientOf([parts.answer]);
    const answer = await open();
    client.close();
    await failureOf(answer.read());
    const lanes = seams.lanes.length;
    expect((await failureOf(open())).message).toContain(FIRESTORE_TRANSPORT_SENTENCES.closed.slice(0, 10));
    expect(seams.lanes).toHaveLength(lanes);
  });
});
