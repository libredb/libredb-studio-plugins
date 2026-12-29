/** How a failure leaves the package. */
import { expect, test } from "bun:test";
import { PROVIDER_ERROR_KEY, PROVIDER_ERROR_POSITION_KEY } from "@libredb/provider-sdk/errors";
import { IotdbError, recordEgressRefusal, refusedBeforeSend, stopped, toThrown } from "../../src/errors";

const carried = (error: unknown): unknown => Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value;

test("one of the package's is the SDK's of its kind, with the server's code and the place", () => {
  const own = new IotdbError("query", "no", 700, { line: 1, column: 3 }, 4);
  const thrown = toThrown(own) as Error;
  expect(carried(thrown)).toMatchObject({ kind: "query", engineCode: "700" });
  expect(Object.getOwnPropertyDescriptor(thrown, PROVIDER_ERROR_POSITION_KEY)?.value).toBe(4);
  expect(thrown.cause).toBe(own);
  expect(carried(toThrown(refusedBeforeSend("no")))).toMatchObject({ outcome: "not-sent" });
});

test("anything else leaves as the very object", () => {
  const [defect, refusal] = [new TypeError("x"), new Error("not allowed")];
  recordEgressRefusal(refusal);
  expect([toThrown(defect), toThrown(refusal)]).toEqual([defect, refusal]);
  expect(toThrown(refusal)).toBe(refusal);
});

test("a signal says whether its time was over, or carries the failure itself", () => {
  const own = new IotdbError("connection", "closed");
  expect(stopped(AbortSignal.abort(own))).toBe(own);
  expect(stopped(AbortSignal.abort(new DOMException("x", "TimeoutError"))).kind).toBe("timeout");
  expect(stopped(AbortSignal.abort("why")).kind).toBe("cancelled");
});
