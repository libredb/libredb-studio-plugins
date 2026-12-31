/** A text of the server before a sentence quotes it: what is withheld, and that no text holds the process. */
import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";
import { shownSentence } from "../../src/shown";
import { growthOf, QUADRATIC } from "../helpers/growth";

const SECRET = "fixture-token/Kq7+vN2";

test("a text that holds the token in any form is withheld, and another is quoted", () => {
  for (const said of [SECRET, encodeURIComponent(SECRET), btoa(SECRET)]) {
    expect(serverText(`the token ${said} is wrong`, secretForms([SECRET]))).not.toContain(said);
  }
  expect(serverText("No cluster leader", secretForms([SECRET]))).toBe("No cluster leader");
});

test("a text that holds the token as JSON inside of JSON is withheld", () => {
  const secret = 'a"b\\c/d';
  let said = secret;
  for (let level = 1; level <= 3; level += 1) {
    said = JSON.stringify(said);
    expect(said).not.toContain(secret);
    expect(serverText(said, secretForms([secret]))).toStartWith("(the server's text was withheld");
  }
});

describe("a long run of one character", () => {
  test.each([..." a1/=:.@%-_\\\"'[({<+\u200b\u00e9\t"])("%j is read once", (character) => {
    const growth = growthOf((size) => {
      const text = character.repeat(size);
      serverText(text, secretForms([SECRET]));
      shownSentence(text);
    }, 16_384);
    expect(growth).toBeLessThan(QUADRATIC);
  });
});

test("a text longer than a sentence needs is left out unread", () => {
  expect(serverText("a".repeat(65_537), secretForms([SECRET]))).toBe(
    "(the server's text was left out because it is longer than 65,536 characters)",
  );
});
