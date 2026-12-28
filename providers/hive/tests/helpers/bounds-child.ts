/**
 * What tests/unit/codec-bounds.test.ts runs in a process of its own, under a memory limit: messages that state far more
 * than they hold, and one that is large and cut small. It prints what each came to.
 */
import { MalformedError } from "../../src/errors";
import { decodeReply, MessageScanner } from "../../src/thrift/codec";

const MAX = 32 * 1024 * 1024;

/** A reply whose field 1 has `type`, `head` as its first bytes and `body` after them. */
function message(type: number, head: Buffer, body: Buffer): Buffer {
  const start = Buffer.concat([Buffer.from([0x80, 1, 0, 2, 0, 0, 0, 1, 0x43, 0, 0, 0, 1, type, 0, 1]), head, body]);
  return Buffer.concat([start, Buffer.of(0)]);
}

function int(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** How reading `bytes` ends, whole and as a stream of chunks of `size`. */
function outcome(bytes: Buffer, size: number): string {
  const ended = (work: () => unknown): string => {
    try {
      return String(work());
    } catch (error) {
      return error instanceof MalformedError ? "malformed" : `${error}`;
    }
  };
  const whole = ended(() => {
    decodeReply(bytes, "C", 1);
    return "read";
  });
  const stream = ended(() => {
    const scanner = new MessageScanner(MAX);
    for (let at = 0; at < bytes.length; at += size) {
      const end = scanner.feed(bytes.subarray(at, at + size));
      if (end !== undefined) return at + end === bytes.length ? "read" : "early";
    }
    return "open";
  });
  return `${whole} ${stream}`;
}

const cases: Readonly<Record<string, () => string>> = {
  length: () => outcome(message(11, int(0x7fffffff), Buffer.alloc(8)), 8),
  elements: () => outcome(message(15, Buffer.concat([Buffer.of(11), int(0x7fffffff)]), Buffer.alloc(8)), 8),
  structs: () => outcome(message(15, Buffer.concat([Buffer.of(12), int(0x7fffffff)]), Buffer.alloc(8)), 8),
  large: () => outcome(message(11, int(MAX - 64), Buffer.alloc(MAX - 64)), 1_024),
  many: () => {
    const count = 6_000_000;
    return outcome(message(15, Buffer.concat([Buffer.of(11), int(count)]), Buffer.alloc(count * 4)), 1_024);
  },
};

console.log(JSON.stringify(Object.fromEntries(Object.entries(cases).map(([name, run]) => [name, { outcome: run() }]))));
