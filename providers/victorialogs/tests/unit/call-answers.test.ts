/** What holds for all the answers of one call. */
import { expect, test } from "bun:test";
import { wholeAnswers } from "../../src/call-answers";
import type { Answer, Send } from "../../src/client";

const answering =
  (answer: Partial<Answer>): Send =>
  async () => ({ lines: [], bytes: 1, partial: false, ...answer });

test("an answer of a part of the storage is none, and one of a server that does not tell is taken", async () => {
  await expect(wholeAnswers(answering({ partial: true }))({ route: "values" })).rejects.toMatchObject({
    kind: "database",
    message: "Part of the server's storage did not answer. Try again.",
  });
  for (const partial of [false, undefined]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
    expect((await wholeAnswers(answering({ partial }))({ route: "values" })).bytes).toBe(1);
  }
});
