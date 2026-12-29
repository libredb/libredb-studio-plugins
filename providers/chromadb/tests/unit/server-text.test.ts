/** A text of the server before a sentence quotes it: what is withheld, and that no text holds the process. */
import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";
import { shownSentence } from "../../src/shown";

const SECRET = "fixture-key/Kq7+vN2";

test("a text that holds the key in any form is withheld, and another is quoted", () => {
  for (const said of [SECRET, encodeURIComponent(SECRET), btoa(SECRET)]) {
    expect(serverText(`the key ${said} is wrong`, secretForms([SECRET]))).not.toContain(said);
  }
  expect(serverText("Collection [docs] does not exist", secretForms([SECRET]))).toBe(
    "Collection [docs] does not exist",
  );
});

describe("64 KB of one character", () => {
  test.each([..." a1/=:.@%-_\\\"'[({<+\u200b\u00e9\t"])("%j is read in well under a second", (character) => {
    const text = character.repeat(65_536);
    const started = performance.now();
    serverText(text, secretForms([SECRET]));
    shownSentence(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
