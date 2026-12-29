/**
 * The error table: a gRPC failure is worded by its code and by what was being done, never by its text, and the text is
 * quoted only where it helps and only when it does not hold the API key.
 */
import { describe, expect, test } from "bun:test";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { ChirpstackFailure, type FailureFacts, grpcFailure, toThrown } from "../../src/errors";
import { secretForms } from "../../src/server-text";
import { TENANT_KEY } from "../helpers/connection";

const FACTS: FailureFacts = { endpoint: "lns.example:8080", tls: false, secretForms: secretForms([TENANT_KEY]) };
const status = (code: number, details = "") => Object.assign(new Error(`${code}: ${details}`), { code, details });
const worded = (code: number, details = "", facts: Partial<FailureFacts> = {}, during: "open" | "read" = "read") => {
  const failure = grpcFailure(status(code, details), { ...FACTS, ...facts }, during);
  if (!(failure instanceof ChirpstackFailure)) throw new Error("not worded");
  return { kind: failure.kind, message: failure.message };
};

describe("a gRPC failure, by its code", () => {
  test("code 16 refuses the key at an open, and later says that ChirpStack does not tell missing from forbidden", () => {
    expect(worded(16, "", {}, "open")).toEqual({
      kind: "authentication",
      message:
        "ChirpStack refused this API key, or the key does not reach the tenant under Tenant ID. A tenant's key opens only with its own Tenant ID.",
    });
    expect(worded(16)).toEqual({
      kind: "permission",
      message:
        "ChirpStack has no such object, or this API key may not read it: it answers both the same way, and a revoked key too.",
    });
  });

  test("code 5 is an object that does not exist, and at an open the tenant", () => {
    expect(worded(5)).toEqual({ kind: "query", message: "ChirpStack has no such object." });
    expect(worded(5, "", {}, "open")).toEqual({
      kind: "config",
      message: "ChirpStack has no tenant with this Tenant ID.",
    });
  });

  test("code 14 names the endpoint, the transport's reason and what the SSL mode may have to do with it", () => {
    const refused = "No connection established. Last error: Error: connect ECONNREFUSED 127.0.0.1:1. Resolution note: ";
    const plain = worded(14, refused);
    expect(plain.kind).toBe("connection");
    expect(plain.message).toBe(
      "Could not reach ChirpStack at lns.example:8080 without TLS: No connection established. Last error: Error: connect ECONNREFUSED 127.0.0.1:1. If a TLS proxy stands in front of ChirpStack, choose an SSL mode under SSL / TLS.",
    );
    expect(worded(14, "self-signed certificate", { tls: true }).message).toBe(
      "Could not reach ChirpStack at lns.example:8080 over TLS: self-signed certificate. ChirpStack's own API port has no TLS: an SSL mode needs a TLS proxy in front of it.",
    );
  });

  test("code 12 is another gRPC server, code 4 a time limit, code 8 an answer past the cap", () => {
    expect(worded(12)).toEqual({
      kind: "connection",
      message: "The server at lns.example:8080 speaks gRPC but not ChirpStack's v4 API.",
    });
    expect(worded(4)).toEqual({ kind: "timeout", message: "ChirpStack did not answer in time." });
    expect(worded(8)).toEqual({
      kind: "query",
      message:
        "ChirpStack's answer is larger than 8 MiB, the most this connection reads at once, or ChirpStack or a proxy in front of it is refusing more requests. Ask for fewer rows, or try again later.",
    });
    expect(worded(7).kind).toBe("permission");
    expect(worded(1).kind).toBe("cancelled");
  });

  test("any other code quotes ChirpStack's text, on one line", () => {
    expect(worded(13, "Invalid string\n length")).toEqual({
      kind: "query",
      message: "ChirpStack refused the request: Invalid string length",
    });
    expect(worded(3).message).toBe("ChirpStack refused the request with gRPC code 3 and no text.");
  });

  test("a quoted text is bounded, and its control characters are shown as escapes", () => {
    const { message } = worded(13, `bad \u0000 ${"x".repeat(50_000)}`);
    expect(message).toStartWith("ChirpStack refused the request: bad \\u0000 xxx");
    expect(message.length).toBeLessThan(600);
  });

  test("a text of very many spaces is read in one pass", () => {
    const text = `a${" ".repeat(65_534)}b`;
    const began = performance.now();
    for (let read = 0; read < 10; read++) {
      expect(worded(13, text).message).toBe("ChirpStack refused the request: a b");
    }
    // Ten reads in one pass each take some milliseconds; a pass from every space took about six seconds.
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  test("the resolver's empty note is left out at the end of a text alone", () => {
    expect(worded(13, "No connection.\n Resolution note: \n").message).toBe(
      "ChirpStack refused the request: No connection.",
    );
    expect(worded(13, "Resolution note: no address").message).toBe(
      "ChirpStack refused the request: Resolution note: no address",
    );
  });

  test.each([3, 13, 14, 2])("a text of code %d that holds the API key is withheld", (code) => {
    const { message } = worded(code, `rejected Bearer ${TENANT_KEY}`);
    expect(message).toContain("withheld");
    expect(message).not.toContain("eyJ");
  });

  test("a text that breaks the API key with a character the logger drops is withheld", () => {
    expect(worded(13, `rejected ${TENANT_KEY.replace(/.{3}/g, "$&\u000b")}`).message).toContain("withheld");
  });

  test("anything that is no gRPC status passes as the very object", () => {
    const refusal = new Error("blocked by the egress rule");
    expect(grpcFailure(refusal, FACTS, "open")).toBe(refusal);
    const own = new ChirpstackFailure("config", "x");
    expect(grpcFailure(own, FACTS, "open")).toBe(own);
    expect(grpcFailure(Object.assign(new Error("io"), { code: "ECONNRESET" }), FACTS, "read")).toHaveProperty(
      "message",
      "io",
    );
  });
});

describe("a failure as the record throws it", () => {
  const record = (error: unknown) => (error as Record<PropertyKey, unknown>)[PROVIDER_ERROR_KEY];

  test("carries its kind, and not-sent only for a refusal before anything was sent", () => {
    expect(record(toThrown(new ChirpstackFailure("permission", "no")))).toEqual({ kind: "permission" });
    expect(record(toThrown(new ChirpstackFailure("refused-before-send", "no")))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
    });
  });

  test("anything else is thrown as itself", () => {
    const defect = new TypeError("defect");
    expect(toThrown(defect)).toBe(defect);
  });
});
