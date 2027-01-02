/** A text of the server before a sentence quotes it: what is withheld, and that no text holds the process. */
import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";
import { shownSentence } from "../../src/shown";

const SECRET = "fixture-password/Kq7+vN2";

test("a text that holds the secret in any form is withheld, and another is quoted", () => {
  for (const said of [SECRET, "fixture-password%2FKq7%2BvN2", "fixture-password%2fKq7%2bvN2", btoa(SECRET)]) {
    expect(serverText(`the password ${said} is wrong`, secretForms([SECRET]))).not.toContain(said);
  }
  expect(serverText("Relation 'docs' unknown.", secretForms([SECRET]))).toBe("Relation 'docs' unknown.");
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

test("a text longer than a sentence needs is left out unread", () => {
  expect(serverText("a".repeat(65_537), secretForms([SECRET]))).toBe(
    "(the server's text was left out because it is longer than 65,536 characters)",
  );
});
