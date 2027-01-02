/** The token of a user: one sign-in for all who wait, a new one for a token refused, and none behind the close. */
import { expect, test } from "bun:test";
import { createTokens } from "../../src/sign-in";

const never = new AbortController().signal;
const counting = (answers: readonly unknown[]) => {
  let asked = 0;
  const tokens = createTokens(async () => {
    const answer = answers[asked++];
    await Bun.sleep(5);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { tokens, asked: () => asked };
};

test("all who wait share one sign-in, and a refused token is followed by one new one", async () => {
  const { tokens, asked } = counting(["a", "b"]);
  expect(await Promise.all([tokens.get(never), tokens.get(never), tokens.get(never)])).toEqual(["a", "a", "a"]);
  expect(asked()).toBe(1);
  tokens.refused("a");
  const again = [tokens.get(never), tokens.get(never)];
  // A second request that carried the first token says so later, and gives up nothing new.
  tokens.refused("a");
  expect(await Promise.all(again)).toEqual(["b", "b"]);
  tokens.refused("a");
  expect(await tokens.get(never)).toBe("b");
  expect([asked(), tokens.had()]).toEqual([2, ["a", "b"]]);
});

test("a failed sign-in is not kept", async () => {
  const { tokens } = counting([new Error("first"), "b"]);
  await expect(tokens.get(never)).rejects.toThrow("first");
  expect(await tokens.get(never)).toBe("b");
});

test.each([undefined, "", "a b", "a\r\nb", 5, "x".repeat(8_193)])("%j is no token", async (answer) => {
  await expect(counting([answer]).tokens.get(never)).rejects.toThrow("The answer is not one of Dgraph.");
});

test("one who stops waiting ends no sign-in of another", async () => {
  const { tokens, asked } = counting(["a"]);
  const stop = new AbortController();
  const stopped = tokens.get(stop.signal);
  const other = tokens.get(never);
  stop.abort();
  await expect(stopped).rejects.toThrow("The request was cancelled.");
  expect(await other).toBe("a");
  await expect(tokens.get(stop.signal)).rejects.toThrow("The request was cancelled.");
  expect(asked()).toBe(1);
});

test("a close forgets the token, also one that comes behind it", async () => {
  const { tokens, asked } = counting(["a"]);
  const late = tokens.get(never);
  tokens.close();
  await expect(late).rejects.toThrow("The connection was closed");
  await expect(tokens.get(never)).rejects.toThrow("The connection was closed");
  expect([asked(), tokens.had()]).toEqual([1, []]);
});

test("the tokens that are looked for in the server's texts do not grow without an end", async () => {
  let count = 0;
  const tokens = createTokens(async () => `t${(count += 1)}`);
  for (let round = 0; round < 12; round += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each sign-in follows the refusal of the one before.
    tokens.refused(await tokens.get(never));
  }
  expect(tokens.had()).toEqual(["t5", "t6", "t7", "t8", "t9", "t10", "t11", "t12"]);
});
