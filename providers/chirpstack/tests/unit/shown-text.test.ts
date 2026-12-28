/** What the server wrote, where a sentence or a label of ours carries it. */
import { describe, expect, test } from "bun:test";
import { secretForms } from "../../src/server-text";
import { leftOut, shownText } from "../../src/shown-text";
import { TENANT_KEY } from "../helpers/connection";

const FORMS = secretForms([TENANT_KEY]);

describe("a text the server wrote", () => {
  test("is shown as it is when it is short, plain and holds no key", () => {
    expect(shownText("K\u00fchlraum 7 \u{1f9ca}", FORMS, 200)).toBe("K\u00fchlraum 7 \u{1f9ca}");
  });

  test("is withheld when it holds the API key, wherever the cut would fall", () => {
    const shown = shownText(`${"x".repeat(190)}${TENANT_KEY}`, FORMS, 200);
    expect(shown).toContain("withheld");
    expect(shown).not.toContain("xxx");
  });

  test("shows its control and direction characters as escapes", () => {
    expect(shownText("a\u0000b\nc\u001b[31md\u202ee", FORMS, 200)).toBe("a\\u0000b\\u000ac\\u001b[31md\\u202ee");
  });

  test("is cut to its bound, never through a character", () => {
    expect(shownText("x".repeat(201), FORMS, 200)).toBe(`${"x".repeat(200)}...`);
    expect(shownText(`${"x".repeat(199)}\u{1f9ca}`, FORMS, 200)).toBe(`${"x".repeat(199)}...`);
  });
});

describe("the fields left out", () => {
  test("are named in order", () => {
    expect(leftOut(["nwkSKey", "appSKey"], FORMS)).toBe("Fields that carry keys were left out: appSKey, nwkSKey.");
  });

  test("are at most 20, each at most 80 characters", () => {
    const names = Array.from({ length: 100_000 }, (_, index) => `n${String(index).padStart(6, "0")}_key`);
    const sentence = leftOut(names, FORMS);
    expect(sentence).toEndWith("n000019_key and 99,980 more.");
    expect(sentence.length).toBeLessThan(400);
    expect(leftOut([`${"y".repeat(5_000)}_key`], FORMS)).toBe(
      `Fields that carry keys were left out: ${"y".repeat(80)}....`,
    );
  });

  test("never repeat the API key", () => {
    const sentence = leftOut([`${TENANT_KEY}_key`, "appSKey"], FORMS);
    expect(sentence).toContain("withheld");
    expect(sentence).toContain("appSKey");
    expect(sentence).not.toContain(TENANT_KEY.slice(0, 40));
  });
});
