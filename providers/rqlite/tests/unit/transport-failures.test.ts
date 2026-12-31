/** What a failure of the runtime says of a request: that it never left, or nothing. */
import { describe, expect, test } from "bun:test";
import { type TransportFailure, TRANSPORT_FAILURES } from "../../src/transport-failures";

const raised = (code: string, syscall?: string) => Object.assign(new Error(code), { code, syscall });
const failureOf = (cause: unknown) => TRANSPORT_FAILURES.failure("network", "failed", { cause }) as TransportFailure;

describe("a request never left where the failure is one of", () => {
  test.each([
    raised("ECONNREFUSED", "connect"),
    raised("EHOSTUNREACH", "connect"),
    raised("ENOTFOUND", "getaddrinfo"),
    raised("EAI_AGAIN"),
    new Error("failed", { cause: raised("ENETUNREACH", "connect") }),
    // A name with more than one address, each of which was dialled.
    Object.assign(new AggregateError([raised("ECONNREFUSED", "connect"), raised("ENETUNREACH", "connect")]), {
      code: "ECONNREFUSED",
    }),
  ])("a dial or a lookup: %p", (cause) => {
    expect(failureOf(cause).ofDial).toBe(true);
  });
});

describe("a request may have been sent where the failure is one of", () => {
  test.each([
    raised("EHOSTUNREACH", "read"),
    raised("ENETUNREACH", "write"),
    raised("ECONNREFUSED"),
    raised("ECONNRESET", "read"),
    Object.assign(new AggregateError([raised("ECONNREFUSED", "connect"), raised("EHOSTUNREACH", "read")]), {
      code: "ECONNREFUSED",
    }),
    Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }),
    undefined,
  ])("a connection that stood, or one that does not say: %p", (cause) => {
    expect(failureOf(cause).ofDial).toBe(false);
  });
});
