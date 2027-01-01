/** A server's words in a sentence: never with the password in any form it may have, never long, on one line. */
import { describe, expect, test } from "bun:test";
import { quotedWords, secretForms, serverText } from "../../src/server-text";
import { PASSWORD, TOKEN, USER } from "../helpers/credentials";

const WITHHELD = "(the server's text was withheld because it contained the configured credential)";

describe("a text that holds the password", () => {
  const signs = 'p"w\\d \u00e9/+';
  const forms = secretForms([PASSWORD, TOKEN, signs]);
  const twice = (text: string) => JSON.stringify(JSON.stringify(text));
  test.each([
    ["as it is", `no ${PASSWORD} here`],
    ["in the header it was sent in", `Basic ${btoa(`${USER}:${PASSWORD}`)}`],
    ["behind another name", `Basic ${btoa(`ab:${PASSWORD}`)} ${btoa(`abc:${PASSWORD}`)}`],
    ["in an address", `?p=${encodeURIComponent(signs)}`],
    ["in JSON", JSON.stringify({ said: signs })],
    ["in JSON in JSON", twice(signs)],
    ["in letters of JSON alone", [...PASSWORD].map((sign) => `\\u00${sign.charCodeAt(0).toString(16)}`).join("")],
    ["with control characters in it", [...PASSWORD].join("\u0000")],
  ])("%s is withheld", (_, text) => {
    expect(serverText(text, forms)).toBe(WITHHELD);
  });

  test("is found by nothing where there is none", () => {
    expect(serverText("a text", secretForms([""]))).toBe("a text");
    expect(serverText(`no ${PASSWORD.slice(1)}`, forms)).toBe(`no ${PASSWORD.slice(1)}`);
  });
});

test("a text too long to be searched is not shown, whatever it holds", () => {
  const long = "\\".repeat(70_000);
  expect(serverText(long, secretForms([PASSWORD]))).not.toContain("\\");
  expect(serverText(long, [])).not.toContain("\\");
});

test("a quote is one line of at most 400 characters, without the signs of a comment", () => {
  expect(quotedWords("\n##  Stopped \r\n\t now ##\n", [])).toBe("Stopped now ##");
  expect(quotedWords(" ## \n", [])).toBeUndefined();
  expect(quotedWords("x".repeat(401), [])).toBe(`${"x".repeat(400)}...`);
  expect(quotedWords("a\u202eb", [])).toBe("a\\u202eb");
});
