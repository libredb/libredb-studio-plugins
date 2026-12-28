/**
 * The form of an application, device and gateway id: what a request path may be built from. Every other character is
 * refused here, so no typed text reaches a URL.
 */
import { describe, expect, test } from "bun:test";
import { readIdentifier } from "../../src/identifiers";

describe("readIdentifier", () => {
  test("takes the server's own form, in either case, and answers it in lower case", () => {
    expect(readIdentifier("app1")).toBe("app1");
    expect(readIdentifier("Otaa-1")).toBe("otaa-1");
    expect(readIdentifier("a".repeat(36))).toBe("a".repeat(36));
    expect(readIdentifier("eui-70b3d57ed0000001")).toBe("eui-70b3d57ed0000001");
  });

  test.each([
    ["too short", "ab"],
    ["too long", "a".repeat(37)],
    ["a leading hyphen", "-app"],
    ["a trailing hyphen", "app-"],
    ["two hyphens", "a--b"],
    ["a path separator", "app1/devices"],
    ["a dot segment", ".."],
    ["a percent escape", "app%2f1"],
    ["a query", "app1?x=1"],
    ["a line break", "app1\n"],
    ["a space", "app 1"],
    ["a letter that lower-cases into ASCII", "\u212Aey1"],
    ["nothing", ""],
  ])("refuses %s", (_what, text) => {
    expect(readIdentifier(text)).toBeUndefined();
  });
});
