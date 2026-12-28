/** A server's text is read up to 65,536 characters; a longer one is left out whole. */
import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";

describe("a server's text", () => {
  test("longer than 65,536 characters is left out before it is read, and one of that length is read", () => {
    const forms = secretForms(["s3cret/Pa ss"]);
    const longest = "s3cret/Pa ss".padEnd(65_536, "x");
    expect(serverText(longest, forms)).toContain("withheld");
    expect(serverText(`${longest}x`, forms)).toBe(
      "(the server's text was left out because it is longer than 65,536 characters)",
    );
  });
});
