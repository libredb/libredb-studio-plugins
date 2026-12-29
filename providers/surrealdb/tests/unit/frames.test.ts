/** The frames of an answer: what each means, and every order and kind that is an answer that broke off. */
import { describe, expect, test } from "bun:test";
import { createFrames, type Frame, type WireResponse } from "../../src/frames";
import { begin, end, failed, inBlock, int, NONE, one, rows, whole } from "../helpers/fake-server";

const BROKEN = "The answer broke off before its end.";

/** Every frame of `messages` up to the end, `behind` being what is read once they are out. */
async function read(messages: readonly WireResponse[], behind = () => {}): Promise<Frame[]> {
  const left = [...messages];
  const next = createFrames(async () => {
    const message = left.shift();
    if (message === undefined) behind();
    return message === undefined ? undefined : { message, parts: 1 };
  }, []);
  const frames: Frame[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- the frames follow each other.
    const frame = await next();
    frames.push(frame);
    if (frame.kind === "end") return frames;
  }
}

describe("a whole answer", () => {
  test("of a list, a value and an error of a statement", async () => {
    const parts = [rows(0, [int(1)], { last: false }), rows(0, [int(2)], { part: 1 }), one(1, NONE), failed(2, "no")];
    expect(await read([begin(3), ...parts, end(3)])).toMatchObject([
      { kind: "begin", statements: 3 },
      { kind: "rows", index: 0, single: false, last: false },
      { kind: "rows", index: 0, values: [int(2)], last: true },
      { kind: "rows", index: 1, values: [NONE], single: true, last: true },
      { kind: "failed", index: 2, error: { kind: "query", message: "no." } },
      { kind: "end" },
    ]);
  });

  test("an error behind rows ends its statement", async () => {
    const parts = [rows(0, [int(1)], { last: false }), failed(0, "late")];
    expect((await read([begin(1), ...parts, end(1)]))[2]).toMatchObject({ kind: "failed", index: 0 });
  });

  test("may have fewer results than statements, as where a RETURN ends a transaction", async () => {
    expect(await read([begin(4), one(0, NONE), one(1, int(1)), end(2)])).toHaveLength(4);
  });

  test("of no statement is an end", async () => {
    expect(await read([begin(0), end(0)])).toHaveLength(2);
  });
});

test("an answer cut at any message broke off", async () => {
  const messages = inBlock([int(1), int(2)]);
  for (let count = 0; count < messages.length; count += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one cut after the other, so a failing one is named.
    await expect(read(messages.slice(0, count))).rejects.toMatchObject({
      kind: "connection",
      message: BROKEN,
      facts: { unsettled: true },
    });
  }
});

test("an error in the place of the end is the run's failure", async () => {
  const error = { frame: "error", error: { message: "stopped", details: { kind: "TimedOut" } } };
  await expect(read([begin(1), error])).rejects.toMatchObject({ kind: "timeout", message: "stopped." });
});

test.each<[string, readonly WireResponse[]]>([
  ["a part before the beginning", [one(0, NONE)]],
  ["a second beginning", [begin(1), begin(1)]],
  ["a frame of an unknown kind", [begin(1), { frame: "notice" }]],
  ["a frame of no kind", [begin(1), {}]],
  ["a part of an unknown kind", [begin(1), { frame: "batch", batch: { kind: "toString", payload: "values" } }]],
  ["a statement past the count", [begin(1), one(1, NONE)]],
  ["a part behind a statement's last one", [begin(1), rows(0, []), rows(0, [], { part: 1 })]],
  ["a second answer of one statement", [begin(1), one(0, NONE), one(0, NONE)]],
  ["a part that is missing", [begin(1), rows(0, [], { last: false }), rows(0, [], { part: 2 })]],
  [
    "a part in another encoding",
    [begin(1), { frame: "batch", batch: { kind: "QUERY_RESPONSE_KIND_SINGLE", payload: "arrow" } }],
  ],
  [
    "one value that is two",
    [begin(1), { frame: "batch", batch: { ...one(0, NONE).batch, values: { values: [NONE, NONE] } } }],
  ],
  ["one value that is none", [begin(1), { frame: "batch", batch: { ...one(0, NONE).batch, values: {} } }]],
  ["an end while a statement has rows", [begin(1), rows(0, [int(1)], { last: false }), end(0)]],
  ["an end without any result", [begin(1), end(0)]],
  ["a frame behind the end", [begin(0), end(0), begin(0)]],
  ["an end that counts another number", [begin(2), one(0, NONE), end(2)]],
])("%s broke off", async (_, messages) => {
  const behind = () => {
    throw new Error("read on");
  };
  await expect(read(messages, behind)).rejects.toMatchObject({ kind: "connection", message: BROKEN });
});

test("the helpers' own answers are whole", async () => {
  expect(await read(whole(int(1), [int(2)]))).toHaveLength(4);
});
