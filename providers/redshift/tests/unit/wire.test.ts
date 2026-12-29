/** The messages: what the package writes, byte by byte, and what it makes of the server's, whole and in parts. */
import { describe, expect, spyOn, test } from "bun:test";
import { MalformedError } from "../../src/errors";
import { cancelRequest, Content, MESSAGE_MAX_BYTES, MessageReader, runs, SSL_REQUEST, startup } from "../../src/wire";
import { headOf } from "../helpers/fake-redshift";
import { complete, ready, row } from "../helpers/messages";

describe("what is written", () => {
  test("is the protocol's requests", () => {
    expect(SSL_REQUEST.toString("hex")).toBe("0000000804d2162f");
    expect(cancelRequest(1, 2).toString("hex")).toBe("0000001004d2162e0000000100000002");
    const first = startup("a", "b");
    expect(first.readInt32BE(0)).toBe(first.length);
    expect(first.readInt32BE(4)).toBe(196_608);
    expect(first.subarray(8, 24).toString()).toBe("user\0a\0database\0");
  });

  test("runs a statement with its values bound as texts, and asks for its columns only where they are read", () => {
    const written = runs({ text: "SHOW $1", values: ['a"b'], described: true, limit: 11 });
    expect(written.toString("latin1")).toBe(
      "P\0\0\0\x13\0SHOW $1\0\0\x01\0\0\x04\x13" +
        'B\0\0\0\x13\0\0\0\0\0\x01\0\0\0\x03a"b\0\0' +
        "D\0\0\0\x06P\0" +
        "E\0\0\0\x09\0\0\0\0\x0b",
    );
    expect(runs({ text: "COMMIT", described: false, limit: 0 }).toString("latin1")).not.toContain("D\0\0\0\x06");
  });
});

/** The messages a reader makes of `chunks`. */
function read(chunks: readonly Buffer[], wants: (letter: string) => boolean = () => true): string[] {
  const seen: string[] = [];
  const reader = new MessageReader({
    begins: (letter) => wants(String.fromCharCode(letter)),
    takes: (letter, content) => void seen.push(`${String.fromCharCode(letter)}:${content.toString("latin1")}`),
  });
  for (const chunk of chunks) reader.push(chunk);
  return seen;
}

describe("what is read", () => {
  const answer = Buffer.concat([row(["a", null]), complete("SELECT 1"), ready("I")]);
  const messages = ["D:\0\x02\0\0\0\x01a\xff\xff\xff\xff", "C:SELECT 1\0", "Z:I"];

  test("is the same whole and cut at every place", () => {
    expect(read([answer])).toEqual(messages);
    for (let at = 1; at < answer.length; at += 1) {
      expect(read([answer.subarray(0, at), answer.subarray(at)])).toEqual(messages);
    }
    expect(read(Array.from(answer, (_, at) => answer.subarray(at, at + 1)))).toEqual(messages);
  });

  test("passes over a message nobody wants, however it comes", () => {
    const wants = (letter: string) => letter !== "D";
    expect(read([answer], wants)).toEqual(messages.slice(1));
    expect(
      read(
        Array.from(answer, (_, at) => answer.subarray(at, at + 1)),
        wants,
      ),
    ).toEqual(messages.slice(1));
  });

  test.each([
    ["a length below its own four bytes", headOf("Z", 3)],
    ["a length of 0", headOf("Z", 0)],
    ["a letter the protocol has none of", headOf("q", 4)],
    ["a message past the bound", headOf("T", MESSAGE_MAX_BYTES + 1)],
    ["a stated length of 4 GiB", headOf("C", 0xffffffff)],
  ])("%s is not the protocol", (_name, bytes) => {
    expect(() => read([bytes])).toThrow(MalformedError);
  });
});

test("memory for a message is taken as its bytes come, and not again for each part", () => {
  const taken: number[] = [];
  const allocate = Buffer.allocUnsafeSlow.bind(Buffer);
  const spy = spyOn(Buffer, "allocUnsafeSlow").mockImplementation((bytes) => {
    taken.push(bytes);
    return allocate(bytes);
  });
  try {
    read([headOf("D", 32 * 1_048_576), Buffer.alloc(1_000)]);
    expect(taken).toEqual([1_000]);
    read([headOf("D", 4 * 1_048_576), ...Array.from({ length: 4_000 }, () => Buffer.alloc(1_024))]);
    expect(taken.length).toBeLessThan(20);
  } finally {
    spy.mockRestore();
  }
});

test("a content is not read past its end, and nothing of it is left over", () => {
  const content = new Content(Buffer.from([0, 1, 65, 0, 9]));
  expect(content.int16()).toBe(1);
  expect(content.text().toString()).toBe("A");
  expect(() => content.end()).toThrow(MalformedError);
  expect(content.byte()).toBe(9);
  content.end();
  expect(() => content.byte()).toThrow(MalformedError);
  expect(() => content.take(-1)).toThrow(MalformedError);
  expect(() => new Content(Buffer.from("no end")).text()).toThrow(MalformedError);
});
