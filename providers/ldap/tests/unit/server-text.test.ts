/** The forms of a password: each way a text of the server could carry it. */
import { expect, test } from "bun:test";
import { secretForms } from "../../src/server-text";

const SECRET = "fixture-key/Kq7+vN2";

test("a text that holds the password as it is or encoded holds one of its forms", () => {
  const forms = secretForms(["", SECRET]);
  const encoded = ["", "a", "ab"].map((before) => btoa(`${before}${SECRET}`));
  for (const said of [SECRET, encodeURIComponent(SECRET), ...encoded]) {
    expect(forms.some((form) => said.includes(form))).toBe(true);
  }
  expect(forms).not.toContain("");
  expect(forms.some((form) => "standalone".includes(form))).toBe(false);
});
