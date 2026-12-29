/** The names behind a name: their order, what is gone, and lists the server cannot have meant. */
import { expect, test } from "bun:test";
import type { Send } from "../../src/client";
import { namesBehind } from "../../src/level";

const answering =
  (body: unknown): Send =>
  async () => ({ body, bytes: 0, parts: 0, whole: "yes", defaultPolicy: undefined });
const behind = (body: unknown, after?: string, most = 10, prefix = "") =>
  namesBehind(answering(body), { prefix, after }, most);

test("names go on behind the last one, whether it is there or not", async () => {
  const names = ["a", "b", "d", "e"];
  expect(await behind(names, undefined, 2)).toEqual({ names: ["a", "b"], more: true, whole: "yes" });
  expect(await behind(names, "b", 2)).toEqual({ names: ["d", "e"], more: false, whole: "yes" });
  expect((await behind(names, "c", 1)).names).toEqual(["d"]);
  expect((await behind(names, "e")).names).toEqual([]);
  expect((await behind(names, "0")).names).toEqual(names);
});

test("the order is that of the bytes, which is not that of the code units", async () => {
  const names = ["\ue000", "\u{1f600}"];
  expect(["\u{1f600}", "\ue000"].sort()).toEqual(["\u{1f600}", "\ue000"]);
  expect((await behind(names, "\ue000")).names).toEqual(["\u{1f600}"]);
});

test("a name the server wrote another character into stands out of order, or twice, and none is lost", async () => {
  const names = ["a", "\ufffd", "\ufffd", "b\ufffd", "c"];
  expect((await behind(names)).names).toEqual(["a", "b\ufffd", "c", "\ufffd"]);
  expect((await behind(names, "c")).names).toEqual(["\ufffd"]);
});

test("a name without the prefix, or no list of texts, is no answer of Consul", async () => {
  for (const body of [["x"], [1], {}, null]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after another.
    await expect(behind(body, undefined, 10, "a")).rejects.toThrow("Consul");
  }
});
