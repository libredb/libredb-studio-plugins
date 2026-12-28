import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";
import { TENANT_KEY } from "../helpers/connection";

const WITHHELD = "(the server's text was withheld because it contained the configured credential)";

describe("a server's own text", () => {
  test("is passed on when it does not hold the key", () => {
    const text = "Object does not exist (id: dddddddddddddddd)";
    expect(serverText(text, secretForms([TENANT_KEY]))).toBe(text);
    expect(serverText(text, secretForms([]))).toBe(text);
  });

  test.each([
    ["as sent", `bad token ${TENANT_KEY}`],
    ["one segment of the token", `claims ${TENANT_KEY.split(".")[1]} refused`],
    ["in base64", Buffer.from(`Bearer ${TENANT_KEY}`).toString("base64")],
    ["percent-encoded", encodeURIComponent(TENANT_KEY)],
    ["behind JSON escapes", JSON.stringify(JSON.stringify(TENANT_KEY)).replaceAll("e", "\\u0065")],
    ["split by a control character", `${TENANT_KEY.slice(0, 5)}\u0000${TENANT_KEY.slice(5)}`],
  ])("is withheld whole when it holds the key %s", (_form, text) => {
    expect(serverText(text, secretForms([TENANT_KEY]))).toBe(WITHHELD);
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
