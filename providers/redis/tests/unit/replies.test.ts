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
