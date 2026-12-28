/**
 * The package's reader of RESP2 (src/resp.ts): held against ioredis's own on random replies, cut into chunks at every
 * place, and to the bounds of a reply that is gathered whole.
 */
import { createRequire } from "node:module";
import { describe, expect, test } from "bun:test";
import {
  type ReplySink,
  ReplyTooLargeError,
  type ReplyValue,
  replyDecoder,
  VALUE_BYTES,
  WHOLE_REPLY_MAX_BYTES,
} from "../../src/resp";
import { randomReply, respBytes, type RespPart, seeded } from "../helpers/resp-bytes";

const { Decoder } = createRequire(import.meta.url)("../../../../node_modules/ioredis/built/resp/decoder.js") as {
  Decoder: new (callbacks: object) => { write(chunk: Buffer): void };
};

/** What a decoder hands the driver, an error by its class's name and words. */
function recorder() {
  const told: unknown[] = [];
  const plain = (value: unknown): unknown => {
    if (value instanceof Error) return { error: `${value.name}: ${value.message}`, isError: true };
    if (Buffer.isBuffer(value)) return `bytes ${value.toString("latin1")}`;
    return Array.isArray(value) ? value.map(plain) : value;
  };
  return {
    told,
    callbacks: {
      onReply: (reply: unknown) => told.push({ reply: plain(reply) }),
      onErrorReply: (error: Error) => told.push({ failed: plain(error) }),
    },
  };
}

/** What the package's reader hands the driver of `chunks`. */
function read(chunks: readonly Buffer[]): unknown[] {
  const { told, callbacks } = recorder();
  const decoder = replyDecoder(
    callbacks,
    () => true,
    () => undefined,
  );
  for (const chunk of chunks) decoder.write(chunk);
  return told;
}

/** A sink that keeps every part it is told of, and wants a value where `wanted` says so. */
class Parts implements ReplySink {
  readonly parts: unknown[] = [];
  constructor(private readonly wanted: (bytes: number) => boolean = () => true) {}
  list(count: number): void {
    this.parts.push(["list", count]);
  }
  listEnd(): void {
    this.parts.push("end");
  }
  wants(bytes: number): boolean {
    this.parts.push(["size", bytes]);
    return this.wanted(bytes);
  }
  value(value: ReplyValue): void {
    this.parts.push(value instanceof Error ? value.message : (value?.toString() ?? null));
  }
}

const REPLIES: readonly RespPart[] = [
  { line: "+OK" },
  ["a\r\nb", { line: ":-12" }, [], [null, { line: "-ERR no" }, { line: "*-1" }, ["", "x"]]],
  { line: "-WRONGTYPE not that" },
  null,
  "",
  [],
];

describe("the package's reader of RESP2", () => {
  test("hands the driver what ioredis's own hands it, on random replies in random chunks", () => {
    const random = seeded(20_261_228);
    for (let round = 0; round < 3_000; round += 1) {
      const bytes = Buffer.concat(Array.from({ length: 3 }, () => respBytes(randomReply(random))));
      const chunks: Buffer[] = [];
      for (let at = 0; at < bytes.length;) {
        const to = at + 1 + Math.floor(random() * 30);
        chunks.push(bytes.subarray(at, to));
        at = to;
      }
      const theirs = recorder();
      // The types as ioredis asks for them under `stringNumbers`: an integer's digits, a text's bytes.
      const mapping = { 58: String, 36: Buffer, 43: Buffer };
      const decoder = new Decoder({ ...theirs.callbacks, getTypeMapping: () => mapping, onPush: () => {} });
      for (const chunk of chunks) decoder.write(chunk);
      expect(read(chunks)).toEqual(theirs.told);
    }
  });

  test("reads the same replies wherever their bytes are cut", () => {
    const bytes = Buffer.concat(REPLIES.map(respBytes));
    const whole = read([bytes]);
    expect(whole).toHaveLength(REPLIES.length);
    for (let first = 0; first <= bytes.length; first += 1) {
      for (let second = first; second <= bytes.length; second += 1) {
        expect(read([bytes.subarray(0, first), bytes.subarray(first, second), bytes.subarray(second)])).toEqual(whole);
      }
    }
    expect(read([...bytes].map((byte) => Buffer.from([byte])))).toEqual(whole);
  });

  test("keeps no view of the chunks it was handed", () => {
    const kept: unknown[] = [];
    const decoder = replyDecoder(
      { onReply: (reply) => kept.push(reply), onErrorReply: () => {} },
      () => true,
      () => undefined,
    );
    const chunk = Buffer.from("*2\r\n+OK\r\n$3\r\nabc\r\n");
    decoder.write(chunk);
    chunk.fill(0);
    expect(kept).toEqual([[Buffer.from("OK"), Buffer.from("abc")]]);
  });

  test("tells a sink a list's count before its elements and a value's size before its bytes", () => {
    const sink = new Parts();
    const { told, callbacks } = recorder();
    const decoder = replyDecoder(
      callbacks,
      () => true,
      () => sink,
    );
    decoder.write(Buffer.from("*3\r\n$4\r\n"));
    expect(sink.parts).toEqual([
      ["list", 3],
      ["size", 4],
    ]);
    decoder.write(Buffer.from("text\r\n*0\r\n-ERR inside\r\n"));
    expect(sink.parts.slice(2)).toEqual(["text", ["list", 0], "end", ["size", 10], "ERR inside", "end"]);
    // The command is answered with no more than that its reply ended.
    expect(told).toEqual([{ reply: null }]);
  });

  test("reads past a value its sink does not want, and an error that is the whole reply is the command's", () => {
    const sink = new Parts((bytes) => bytes < 3);
    const { told, callbacks } = recorder();
    const decoder = replyDecoder(
      callbacks,
      () => true,
      () => sink,
    );
    for (const byte of Buffer.from("*2\r\n$5\r\nabcde\r\n$2\r\nfg\r\n-ERR no\r\n")) decoder.write(Buffer.from([byte]));
    expect(sink.parts).toEqual([["list", 2], ["size", 5], ["size", 2], "fg", "end"]);
    expect(told).toEqual([{ reply: null }, { failed: { error: "ReplyError: ERR no", isError: true } }]);
  });

  test.each([
    ["a type RESP2 does not have", "%1\r\n", 'Unknown RESP type 37 "%"'],
    ["a size that is no number", "$ab\r\n", 'Invalid RESP size "ab"'],
    ["a size below nil's", "$-5\r\n", 'Invalid RESP size "-5"'],
    ["a size that is missing", "$\r\n", 'Invalid RESP size ""'],
    ["a list longer than any array", "*4294967296\r\n", "A RESP list of 4294967296 elements is longer than any"],
    ["a line that ends without a carriage return", "+OK\n", "Expected CRLF at the end of a RESP line"],
    ["an empty line", "\r\n", "Expected CRLF at the end of a RESP line"],
    ["a text longer than its size", "$2\r\nabc\r\n", "Expected CRLF after length-prefixed string, got byte 99"],
  ])("throws on %s", (_name, bytes, message) => {
    expect(() => read([Buffer.from(bytes)])).toThrow(message);
  });

  test("throws on a reply that begins where no command waits for one, and reads nothing after that", () => {
    const { told, callbacks } = recorder();
    let waiting = 1;
    const decoder = replyDecoder(
      { ...callbacks, onReply: (reply) => (callbacks.onReply(reply), (waiting -= 1)) },
      () => waiting > 0,
      () => undefined,
    );
    // The line end of the first reply comes with the second one, as a peer that answers twice sends them.
    decoder.write(Buffer.from("+OK\r"));
    expect(() => decoder.write(Buffer.from(`\n+${"x".repeat(200)}\r\n`))).toThrow(
      `The server sent what no command waits for: ${JSON.stringify(`+${"x".repeat(79)}`)}`,
    );
    waiting = 1;
    decoder.write(Buffer.from("+LATER\r\n"));
    expect(told).toEqual([{ reply: "bytes OK" }]);
  });

  test("reads on in a reply whose command was answered for meanwhile", () => {
    // The driver drops a command it gave up on from its queue at once, and its reply may still be coming.
    const { told, callbacks } = recorder();
    let waiting = true;
    const decoder = replyDecoder(
      callbacks,
      () => waiting,
      () => undefined,
    );
    decoder.write(Buffer.from("*2\r\n$3\r\na"));
    waiting = false;
    decoder.write(Buffer.from("bc\r\n+O"));
    decoder.write(Buffer.from("K\r\n"));
    expect(told).toEqual([{ reply: ["bytes abc", "bytes OK"] }]);
  });

  test("throws on a line that never ends, once it is as long as a reply that is held may be", () => {
    const chunk = Buffer.alloc(WHOLE_REPLY_MAX_BYTES, "a");
    expect(() => read([Buffer.from("+"), chunk])).toThrow("A RESP line is longer than");
  });
});

describe("a reply gathered whole", () => {
  const TOO_LARGE = {
    failed: {
      error:
        "ReplyTooLargeError: the reply is larger than the 16 MiB that are held of one here. The editor reads a large reply a part at a time.",
      isError: true,
    },
  };

  test("is answered at the bound, and fails one byte past it, and the reply after it is answered", () => {
    const { told, callbacks } = recorder();
    let size = 0;
    const decoder = replyDecoder(
      { ...callbacks, onReply: (reply) => (size = (reply as Buffer).length) },
      () => true,
      () => undefined,
    );
    decoder.write(respBytes(Buffer.alloc(WHOLE_REPLY_MAX_BYTES)));
    expect(size).toBe(WHOLE_REPLY_MAX_BYTES);
    decoder.write(respBytes(Buffer.alloc(WHOLE_REPLY_MAX_BYTES + 1)));
    expect(told).toEqual([TOO_LARGE]);
    decoder.write(respBytes("next"));
    expect(size).toBe(4);
  });

  test("counts what its elements take as objects, however small they are", () => {
    const count = WHOLE_REPLY_MAX_BYTES / VALUE_BYTES;
    const small = Buffer.from(":1\r\n".repeat(count));
    expect(read([Buffer.from(`*${count}\r\n`), small])).toHaveLength(1);
    expect(read([Buffer.from(`*${count + 1}\r\n`), small, Buffer.from(":1\r\n+OK\r\n")])).toEqual([
      TOO_LARGE,
      { reply: "bytes OK" },
    ]);
  });

  test("says what it took when its reading stopped", () => {
    let failure: unknown;
    const decoder = replyDecoder(
      { onReply: () => {}, onErrorReply: (error) => (failure = error) },
      () => true,
      () => undefined,
    );
    decoder.write(respBytes([Buffer.alloc(WHOLE_REPLY_MAX_BYTES), "more", ["and more"]]));
    expect(failure).toBeInstanceOf(ReplyTooLargeError);
    expect((failure as ReplyTooLargeError).bytes).toBe(WHOLE_REPLY_MAX_BYTES + 3 * VALUE_BYTES);
  });
});
