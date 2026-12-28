/** The error table: each failure's kind and what its sentence says, and which errors it leaves alone. */
import { describe, expect, test } from "bun:test";
import { CallFailure, type FailureCategory, failureOf, toCallFailure, type TlsProblem } from "../../src/error-table";
import { GnmiFailure } from "../../src/errors";
import { MalformedAnswer } from "../../src/values";

const call = { signal: new AbortController().signal, deadline: 2, now: 1 };
const status = (code: number, details: string) => Object.assign(new Error(details), { code, details });
const classified = (error: unknown, over: Partial<typeof call> = {}, forms: string[] = []) =>
  toCallFailure(error, "Get", { ...call, ...over }, forms) as CallFailure;

const connection = (cause: string) => `No connection established. Last error: ${cause}. Resolution note: `;

describe("a failure's category", () => {
  test.each<[string, FailureCategory, TlsProblem | null]>([
    ["Name resolution failed for target dns:x:1", "dns", null],
    ["Connection dropped", "dropped", null],
    ["Channel closed before call started", "closed", null],
    [connection("connect ECONNREFUSED 127.0.0.1:1"), "refused", null],
    [connection("getaddrinfo ENOTFOUND x"), "dns", null],
    [connection("connect ETIMEDOUT"), "unreachable", null],
    [connection("unable to verify the first certificate"), "tls", "chain"],
    [connection("self-signed certificate in certificate chain"), "tls", "chain"],
    [connection("Hostname/IP does not match certificate's altnames: Host: x"), "tls", "name"],
    [connection("certificate has expired"), "tls", "expired"],
    [connection("SSL routines:ssl3_get_record:wrong version number"), "tls", "not-tls"],
    [connection("SSL routines:ssl3_read_bytes:tlsv13 alert certificate required"), "tls", "client-certificate"],
    [connection("SSL routines:ssl3_read_bytes:tlsv1 alert unknown ca"), "tls", "client-certificate"],
    [connection("SSL routines::no protocols available"), "tls", "other"],
    ["the gNMI process restarts", "unavailable", null],
  ])("UNAVAILABLE with %j is %s", (details, category, tls) => {
    const failure = classified(status(14, details));
    expect(failure.category).toBe(category);
    expect(failure.facts.tls ?? null).toBe(tls);
    // grpc-js's own words stay out; only a target's are kept.
    expect(failure.facts.said ?? null).toBe(category === "unavailable" ? details : null);
  });

  test("RESOURCE_EXHAUSTED is the package's own bound or the target's", () => {
    expect(classified(status(8, "Received message larger than max (123 vs 100)")).category).toBe("receive-cap");
    expect(classified(status(8, "too many subscriptions")).category).toBe("target-limit");
  });

  test("an answer the decoder refuses is too large or no gNMI message", () => {
    const parts = "Response message parsing error: the answer has more parts than this provider decodes";
    expect(classified(status(13, parts)).category).toBe("receive-cap");
    const failure = classified(status(13, "Response message parsing error: index out of range: 3 + 9 > 5"));
    expect(failure.category).toBe("malformed");
    expect(failure.facts.problem).toBe("it is not a message of gNMI");
  });

  test("an aborted call is the caller's cancel, or the deadline once it has passed", () => {
    const signal = AbortSignal.abort();
    expect(classified(new Error("x"), { signal }).category).toBe("cancelled");
    expect(classified(new Error("x"), { signal, now: 2 }).category).toBe("deadline");
    expect(classified(new MalformedAnswer("it is odd")).facts.problem).toBe("it is odd");
  });

  test("an unknown status keeps its number, and a defect of the package stays itself", () => {
    expect(classified(status(99, "x")).facts.status).toBe("code 99");
    const defect = new TypeError("undefined is not a function");
    expect(classified(defect)).toBe(defect as never);
    expect(failureOf(defect, { endpoint: "h:1", phase: "read", waited: 1 })).toBe(defect);
  });
});

describe("a failure's sentence", () => {
  const context = { endpoint: "switch1:9339", asked: "/a/b", waited: 30_000 };
  test.each<[FailureCategory, "open" | "read", string, string]>([
    ["unauthenticated", "read", "authentication", "switch1:9339 refused the user name or the password"],
    ["permission-denied", "open", "authentication", "refused this account"],
    ["permission-denied", "read", "query", "may not read /a/b"],
    ["unimplemented", "read", "query", '"once"'],
    ["invalid-argument", "read", "query", "refused the path /a/b"],
    ["not-found", "read", "query", "nothing at /a/b"],
    ["refused", "open", "connection", "refused the connection"],
    ["dns", "open", "connection", "could not be resolved"],
    ["dropped", "read", "connection", "was lost"],
    ["unreachable", "open", "connection", "No connection to switch1:9339"],
    ["unavailable", "read", "connection", "cannot serve gNMI now"],
    ["deadline", "read", "timeout", "within 30 s"],
    ["cancelled", "read", "cancelled", "cancelled"],
    ["receive-cap", "read", "query", "16 MiB or 1,000,000 fields and values"],
    ["target-limit", "read", "query", "a limit of its own"],
    ["closed", "read", "connection", "was closed"],
    ["tls", "open", "connection", "Nothing was sent"],
  ])("%s at the %s is %s", (category, phase, kind, words) => {
    const failure = failureOf(new CallFailure(category, "Get"), { ...context, phase }) as GnmiFailure;
    expect(failure).toBeInstanceOf(GnmiFailure);
    expect(failure.kind).toBe(kind as GnmiFailure["kind"]);
    expect(failure.message).toContain(words);
  });

  test("a wait of less than a second is told in milliseconds", () => {
    const failure = failureOf(new CallFailure("deadline", "Get"), { ...context, phase: "read", waited: 400 });
    expect((failure as GnmiFailure).message).toEndWith("within 400 ms.");
  });

  test("an answer that could not be read says what was wrong with it", () => {
    const failure = new CallFailure("malformed", "Get", { problem: "it is not a message of gNMI" });
    expect((failureOf(failure, { ...context, phase: "read" }) as GnmiFailure).message).toBe(
      "The target's answer for /a/b could not be read: it is not a message of gNMI.",
    );
  });

  test("a call that is not a Get names the call, and an open names the root", () => {
    const failure = failureOf(new CallFailure("unimplemented", "Subscribe"), {
      endpoint: "h:1",
      phase: "open",
      waited: 1,
    }) as GnmiFailure;
    expect(failure.message).toContain("does not serve Subscribe in the form asked for the root of the tree");
  });
});
