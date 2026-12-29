/** What the failures of a write and of a read say, and which of them concern one answer alone. */
import { expect, test } from "bun:test";
import {
  ConsulError,
  holdsToken,
  isOfOneAnswer,
  notConsul,
  refusedBeforeSend,
  TotalReached,
  unsent,
  unsettled,
} from "../../src/errors";

test("a write without an answer may have been carried out, and one that was not sent was not", () => {
  expect(unsettled("timeout", "Too late", true)).toMatchObject({
    fate: "unknown",
    message: "Too late. The write may have been carried out. Read the keys before you send it again.",
  });
  expect(unsettled("timeout", "Too late.", false)).toMatchObject({ fate: undefined, message: "Too late." });
  expect(unsent("connection", "Nobody.", true)).toMatchObject({
    fate: "not-sent",
    message: "Nobody. Nothing was written.",
  });
  expect(refusedBeforeSend("Wrong.").message).toBe("Wrong. Nothing was sent.");
});

test("an answer that holds the token says what to do next, of a read and of a write", () => {
  const holds = "The server's answer repeats the ACL token of this connection, so it is not shown.";
  expect(holdsToken(false).message).toBe(`${holds} Name other keys to read.`);
  expect(holdsToken(true).message).toBe(
    `${holds} The write may have been carried out. Read the keys before you send it again.`,
  );
});

test("a refusal, a size and a held token concern one answer, and the bound of the call does not", () => {
  const ofOne = [new ConsulError("permission", ""), new ConsulError("byte-budget-refusal", ""), holdsToken(false)];
  expect(ofOne.map(isOfOneAnswer)).toEqual([true, true, true]);
  const others = [new TotalReached(""), new ConsulError("authentication", ""), notConsul(), new Error("a defect")];
  expect(others.map(isOfOneAnswer)).toEqual([false, false, false, false]);
});
