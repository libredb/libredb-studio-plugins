/**
 * The one request for messages, from whatever a person, a tree or a link hands the package. A request to the same
 * address without `peekonly=true` takes messages from their reader, so every form that reaches it is read here as it
 * is sent.
 */
import { describe, expect, test } from "bun:test";
import { AzureError } from "../../src/errors";
import { runStatement } from "../../src/execute";
import { describeOne, KINDS, listKind, readSource } from "../../src/objects";
import { createPositions } from "../../src/positions";
import { type AzureRequest, targetOf } from "../../src/requests";
import { createRuns } from "../../src/runs";
import { readBlob, statBlob } from "../../src/content";
import { scanKeys } from "../../src/key-scan";
import { blobIn } from "../../src/names";
import { answerOf } from "../helpers/answers";

const PEEK = /^\/(?:%24)?[a-z0-9-]+\/messages\?peekonly=true&numofmessages=(?:[1-9]|[12][0-9]|3[0-2])$/;
/** An address of messages, however it is written: `messages` alone is the name of a queue. */
const ABOUT_MESSAGES = /^\/[^?]+\/messages/i;

/** Sends nothing, and holds each request as the address it would be sent to. */
function recorder() {
  const addresses: string[] = [];
  const send = async (request: AzureRequest) => {
    const { service, path, query, method } = targetOf(request, "");
    expect(["GET", "HEAD"]).toContain(method);
    if (service === "queue") addresses.push(`${path}${query === "" ? "" : `?${query}`}`);
    return answerOf("<QueueMessagesList/>");
  };
  const messages = () => addresses.filter((address) => ABOUT_MESSAGES.test(decodeURIComponent(address)));
  return { send, addresses, messages };
}

/** The same numbers in every run. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

const PIECES = [
  ...["jobs", "a", "$logs", "-", "messages", "jobs/messages", "peekonly=false", "numofmessages=32", "JOBS"],
  ...[
    "/",
    "?",
    "&",
    "#",
    "%2F",
    "%3F",
    "%26",
    "..",
    "./",
    "\\",
    ";",
    "=",
    " ",
    "+",
    "\r\n",
    "\0",
    "\u{1f600}",
    "é",
    "",
  ],
];
const COUNTS = [1, 2, 31, 32, 33, 0, -1, 1.5, 1e9, "32", "1&peekonly=false", null, [1]];

describe("2,000 texts of the editor", () => {
  const roll = dice(20_270_101);
  const pick = <Each>(from: readonly Each[]): Each => from[roll(from.length)]!;
  const name = () => Array.from({ length: 1 + roll(4) }, () => pick(PIECES)).join("");
  const body = (): object => ({
    queue: name(),
    ...(roll(2) === 0 ? {} : { limit: pick(COUNTS) }),
    ...(roll(8) === 0 ? { [name()]: pick(COUNTS) } : {}),
  });

  test("send a peek in its one form, or nothing", async () => {
    const { send, addresses, messages } = recorder();
    const [runs, positions] = [createRuns(), createPositions()];
    let refused = 0;
    for (let at = 0; at < 2_000; at += 1) {
      const statement = JSON.stringify({ messages: body() });
      const input = {
        send,
        positions,
        run: runs.start(undefined),
        statement,
        page: { limit: 501, offset: 0 },
      } as const;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure stands beside its own text.
        await runStatement({ ...input, ofKeyRange: false });
      } catch (error) {
        if (!(error instanceof AzureError)) throw error;
        expect(error.kind).toBe("refused-before-send");
        refused += 1;
      }
    }
    expect(addresses.filter((address) => !PEEK.test(address))).toEqual([]);
    expect(messages().length + refused).toBe(2_000);
    expect(messages().length).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(1_000);
  });
});

test("nothing else the package does asks for messages, whatever an object is called", async () => {
  const { send, messages } = recorder();
  const names = [...PIECES, "jobs/messages?numofmessages=1", "jobs/Messages", "jobs/%6dessages"];
  const works = names.flatMap((name) => [
    () => statBlob(send, blobIn([name])),
    () => readBlob(send, blobIn([name]), {} as never),
    () => scanKeys(send, { container: [name], count: 10 } as never),
  ]);
  for (const name of names) {
    for (const kind of KINDS) {
      works.push(
        () => describeOne(send, kind, [name]) as never,
        () => readSource(send, kind, [name]) as never,
        () => listKind(send, kind, { kind, name }) as never,
      );
    }
  }
  await Promise.allSettled(works.map(async (work) => work()));
  expect(messages()).toEqual([]);
});
