/** The marks of a connection: as many as its requests, used again and again, and never one whose statement may run. */
import { expect, test } from "bun:test";
import { createMarks } from "../../src/marks";

const never = new AbortController().signal;

test("two are taken at once, and a third waits for the first that is handed back", async () => {
  const marks = createMarks();
  const [first, second] = [await marks.take(never), await marks.take(never)];
  expect(first.text).toMatch(/^studio-[0-9a-f]{16}-1$/);
  expect(second.text).toMatch(/^studio-[0-9a-f]{16}-2$/);
  const third = marks.take(never);
  second.release(false);
  second.release(false);
  expect((await third).text).toBe(second.text);
  first.release(false);
  expect((await marks.take(never)).text).toBe(first.text);
});

test("the place of a statement that may still run gets another mark", async () => {
  const marks = createMarks();
  const first = await marks.take(never);
  const second = await marks.take(never);
  const waits = marks.take(never);
  first.release(true);
  const next = await waits;
  expect(next.text).toMatch(/-1$/);
  expect(next.text).not.toBe(first.text);
  second.release(true);
  expect((await marks.take(never)).text).not.toBe(second.text);
});

test("a wait that is given up takes no mark with it", async () => {
  const marks = createMarks();
  const [first] = [await marks.take(never), await marks.take(never)];
  const stop = new AbortController();
  const gone = marks.take(stop.signal);
  stop.abort();
  await expect(gone).rejects.toMatchObject({ kind: "cancelled", facts: { neverSent: true } });
  await expect(marks.take(stop.signal)).rejects.toMatchObject({ kind: "cancelled" });
  const waits = marks.take(never);
  first.release(false);
  expect((await waits).text).toBe(first.text);
});

test("the marks of two connections differ", async () => {
  const [one, other] = await Promise.all([createMarks().take(never), createMarks().take(never)]);
  expect(one.text).not.toBe(other.text);
});
