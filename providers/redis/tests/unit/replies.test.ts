/** What the rows of a reply take while they are made (src/replies.ts). The rows themselves: rows-as-asked.test.ts. */
import { expect, spyOn, test } from "bun:test";
import { ReplyRows } from "../../src/replies";

test("a value's own memory is given back as soon as its text was read, and memory it shares is not", () => {
  const rows: (readonly unknown[])[] = [];
  const reply = new ReplyRows("LRANGE", ["list", "0", "-1"], { row: (cells) => rows.push(cells), large: () => true });
  const own = Buffer.allocUnsafeSlow(3_000_000).fill("x");
  const shared = Buffer.alloc(8, "abcdefgh");
  const part = shared.subarray(2, 5);

  reply.list(2);
  for (const value of [own, part]) {
    reply.wants(value.length);
    reply.value(value);
  }
  reply.listEnd();

  expect(rows.map(([index, value]) => [index, String(value).length])).toEqual([
    [1, 3_000_000],
    [2, 3],
  ]);
  expect(own.buffer.byteLength).toBe(0);
  expect(shared.toString()).toBe("abcdefgh");
});

test("a text in a list in a list is measured as JSON, and written only where its row is read on", () => {
  const asked: number[] = [];
  const reply = new ReplyRows("EVAL", ["script", "0"], {
    row: () => {},
    large(bytes) {
      asked.push(bytes);
      return false;
    },
  });
  const stringify = spyOn(JSON, "stringify");
  try {
    reply.list(1);
    reply.list(1);
    expect(reply.wants(500_000)).toBe(true);
    reply.value(Buffer.alloc(500_000));
    // Six bytes for each zero byte, the quotes, and the brackets of the text's row and of its list.
    expect(asked).toEqual([3_000_007]);
    expect(stringify).not.toHaveBeenCalled();
  } finally {
    stringify.mockRestore();
  }
});

test("a number in a list in a list takes its digits, and what divides it from the next", () => {
  const sizes: number[] = [];
  const reply = new ReplyRows("EVAL", ["script", "0"], {
    row: (_cells, bytes) => sizes.push(bytes),
    large: () => true,
  });
  const row = (...numbers: readonly string[]): void => {
    reply.list(numbers.length);
    for (const number of numbers) {
      reply.wants(number.length);
      reply.value(number);
    }
    reply.listEnd();
  };

  reply.list(2);
  row();
  row("9223372036854775807", "-1");
  reply.listEnd();

  // The first is past 2^53, so it is written as a text.
  expect(sizes[1]! - sizes[0]!).toBe('"9223372036854775807",-1,'.length);
});

test("an entry of a stream is refused by the count of its fields and values, before they are read", () => {
  const asked: number[] = [];
  const reply = new ReplyRows("XRANGE", ["s", "-", "+"], {
    row: () => {},
    large(bytes) {
      asked.push(bytes);
      return false;
    },
  });

  reply.list(1);
  reply.list(2);
  reply.wants(3);
  reply.value(Buffer.from("1-0"));
  reply.list(300_000);

  expect(asked).toHaveLength(1);
  expect(asked[0]!).toBeGreaterThan(300_000 * 128);
});
