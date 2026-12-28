/** A target's text that holds the password in any of its spellings is withheld whole, and every other text is kept. */
import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";

const SECRET = "s3cret/Pa ss";
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.c2lnbmF0dXJl";

describe("a server's text", () => {
  test.each([
    ["as it is", `denied reader:${SECRET}`],
    ["in base64", `Basic ${base64(SECRET)}`],
    ["in base64 behind one byte", base64(`:${SECRET}`)],
    ["in base64 behind two bytes", base64(`a:${SECRET}`)],
    ["percent-encoded", `user=reader&password=${encodeURIComponent(SECRET)}`],
    ["with JSON escapes", String.raw`{"password":"s3cret\/Pa ss"}`],
    ["with JSON escapes twice over", String.raw`"{\"password\":\"\\u00733cret/Pa ss\"}"`],
    ["with a control character inside", `s3c\u0000ret/Pa ss`],
  ])("with the password %s is withheld whole", (_how, text) => {
    const shown = serverText(text, secretForms([SECRET]));
    expect(shown).toContain("withheld");
    expect(shown).not.toContain("Pa ss");
  });

  test("with a part of a token used as the password is withheld", () => {
    for (const part of JWT.split(".")) expect(serverText(`bad ${part}`, secretForms([JWT]))).toContain("withheld");
  });

  test("without it, or on a connection without a password, is the text itself", () => {
    const text = 'path "a\\/b" \u0007 not found';
    expect(serverText(text, secretForms([SECRET]))).toBe(text);
    expect(serverText(text, secretForms([""]))).toBe(text);
  });

  test("longer than 65,536 characters is left out before it is read, and one of that length is read", () => {
    const forms = secretForms(["s3cret/Pa ss"]);
    const longest = "s3cret/Pa ss".padEnd(65_536, "x");
    expect(serverText(longest, forms)).toContain("withheld");
    expect(serverText(`${longest}x`, forms)).toBe(
      "(the server's text was left out because it is longer than 65,536 characters)",
    );
  });
});
