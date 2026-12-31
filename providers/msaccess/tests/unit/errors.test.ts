/** The failures: the contract's kind of each, and one sentence for each code a reader tells. */
import { expect, test } from "bun:test";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { MsaccessError, outOfTime, readerFailure, refusedBeforeSend, toThrown } from "../../src/errors";
import type { FailureCode, ValueRule } from "../../src/messages";

const own = (error: unknown): unknown =>
  Object.getOwnPropertyDescriptor(toThrown(error) as object, PROVIDER_ERROR_KEY)?.value;

test("a failure of the package leaves as the SDK's of its kind, and a defect as itself", () => {
  expect(own(new MsaccessError("query", "words"))).toMatchObject({ kind: "query" });
  expect(own(refusedBeforeSend("Words."))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  const defect = new TypeError("a defect");
  expect(toThrown(defect)).toBe(defect);
});

test("every code of a reader has a sentence", () => {
  const codes: FailureCode[] = [
    ...(["password-missing", "password-wrong", "password-unneeded", "encryption", "no-table", "system-table"] as const),
    ...(["linked-table", "no-link", "no-column", "nothing-to-read", "row-too-large", "column-type"] as const),
    ...(["changed", "damaged"] as const),
  ];
  const told = codes.map((error) => readerFailure({ error })?.message);
  expect(new Set(told).size).toBe(codes.length);
  expect(told).not.toContain(undefined);
  expect(told.join()).toContain("One row is larger than 16 MiB.");
  const rules: ValueRule[] = ["number", "exact", "boolean", "date", "guid", "text", "binary", "order", "contains"];
  for (const takes of rules) {
    expect(readerFailure({ error: "wrong-value", takes })?.message).toStartWith("A condition does not fit the type");
  }
  expect(readerFailure({ error: "wrong-value" })).toBeUndefined();
});

test("a time is told in seconds", () => {
  expect(outOfTime("look", 15_000).message).toContain("longer than 15 seconds");
  expect(outOfTime("look", 1_000).message).toContain("longer than 1 second ");
  expect(outOfTime("look", -5).message).toContain("longer than 0.1 seconds");
});
