import { expect, test } from "bun:test";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import {
  hasStatus,
  HBaseError,
  isOfOneAnswer,
  isTooLarge,
  refusedBeforeSend,
  toThrown,
  TotalReached,
} from "../../src/errors";

test("a failure leaves as the SDK's error of its kind, and another error as itself", () => {
  const own = new HBaseError("timeout", "Too late.", "unknown");
  const thrown = toThrown(own) as Error;
  expect(thrown.message).toBe("Too late.");
  expect(thrown.cause).toBe(own);
  expect(Object.keys(thrown)).not.toContain("cause");
  expect(Object.getOwnPropertyDescriptor(thrown, PROVIDER_ERROR_KEY)?.value).toMatchObject({ kind: "timeout" });
  const refused = toThrown(refusedBeforeSend("No. Nothing was sent.")) as Error;
  expect(Object.getOwnPropertyDescriptor(refused, PROVIDER_ERROR_KEY)?.value).toMatchObject({
    kind: "refused-before-send",
    outcome: "not-sent",
  });
  const other = new RangeError("a defect");
  expect(toThrown(other)).toBe(other);
});

test("one answer that is too large is told from all of them together, and from a failure of the connection", () => {
  expect(isTooLarge(new HBaseError("byte-budget-refusal", "x"))).toBe(true);
  expect(isTooLarge(new TotalReached("x"))).toBe(false);
  expect(isOfOneAnswer(new HBaseError("database", "x", undefined, 500))).toBe(true);
  for (const error of [
    new HBaseError("authentication", "x", undefined, 401),
    new HBaseError("connection", "x"),
    new Error("x"),
  ]) {
    expect(isOfOneAnswer(error)).toBe(false);
  }
  expect(hasStatus(new HBaseError("database", "x", undefined, 500), 500)).toBe(true);
  expect(hasStatus(new Error("x"), 500)).toBe(false);
});
