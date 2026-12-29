/** What the answers that are no success become: the kind Studio reads, and words that hold no credential. */
import { describe, expect, test } from "bun:test";
import { secretForms } from "../../src/server-text";
import { failedStatement, isTokenRefused, refusalOf, tokenRefusalOf } from "../../src/refusals";
import type { OperationName } from "../../src/operations";
import { CLIENT_ID, CLIENT_SECRET, TOKEN } from "../helpers/credentials";

const FORMS = secretForms([TOKEN, `${CLIENT_ID}:${CLIENT_SECRET}`]);
const refused = (status: number, body: unknown, operation: OperationName = "table") =>
  refusalOf(status, body, { operation, secretForms: FORMS });
const said = (error_code: unknown, message: string) => ({ error_code, message });

describe("an answer that is no success", () => {
  test("401 is a refused token", () => {
    const failure = refused(401, said("UNAUTHENTICATED", "Credential was not sent"));
    expect(failure.kind).toBe("authentication");
    expect(failure.message).toBe(
      "Databricks refused the token. It may be wrong, expired or revoked, or belong to another workspace.",
    );
    expect(isTokenRefused(failure)).toBe(true);
  });

  test("403 is one only where its words say so", () => {
    expect(refused(403, said(403, "Invalid access token.")).kind).toBe("authentication");
    const failure = refused(403, said("PERMISSION_DENIED", "User lacks SELECT on the table"));
    expect(failure.kind).toBe("permission");
    expect(failure.message).toBe(
      "This token may not read a table's description. It takes the scope unity-catalog with Read, and SELECT. User lacks SELECT on the table.",
    );
    expect(isTokenRefused(failure)).toBe(false);
  });

  test("404 says what is not there", () => {
    expect(refused(404, said("RESOURCE_DOES_NOT_EXIST", "Statement 1 does not exist"), "status").message).toBe(
      "Databricks no longer holds this statement.",
    );
    expect(refused(404, said("TABLE_DOES_NOT_EXIST", "Table 'main.a.b' does not exist.")).message).toBe(
      "Table 'main.a.b' does not exist.",
    );
    expect(refused(404, "<html>404</html>").message).toContain("not Databricks'");
  });

  test("400 says the server's words", () => {
    const failure = refused(400, said("INVALID_PARAMETER_VALUE", "warehouse_id is not valid"), "start");
    expect([failure.kind, failure.message]).toEqual(["query", "warehouse_id is not valid"]);
  });

  test("429 can be asked again", () => {
    const failure = refused(429, said("REQUEST_LIMIT_EXCEEDED", "Too many"), "start");
    expect(failure.kind).toBe("query");
    expect(failure.message).toBe("Databricks takes no more requests at the moment. Nothing was started.");
    expect(refused(429, undefined).message).toBe("Databricks takes no more requests at the moment. Wait a little.");
  });

  test.each([500, 502, 503, 504])("%d at a start leaves open what became of it", (status) => {
    const failure = refused(status, said("INTERNAL_ERROR", "x"), "start");
    expect(failure.kind).toBe("connection");
    expect(failure.message).toContain("may have been started");
    expect(failure.message).toContain("Query History");
    expect(failure.facts.unsettled).toBe(true);
    expect(refused(status, "<html>gateway</html>").message).toBe(`Databricks could not answer: HTTP status ${status}.`);
  });

  test("a body of another service is told", () => {
    for (const body of ["<html>login</html>", undefined, [], null, "x"]) {
      expect(refused(400, body).message).toContain("not Databricks'");
    }
  });

  test("words with a credential in them are withheld, in each of its forms", () => {
    for (const form of FORMS) {
      for (const status of [400, 403, 404, 500]) {
        const { message } = refused(status, said("X", `your request held ${form} in it`));
        expect(message).not.toContain(form);
        expect(message).toContain("withheld");
      }
      expect(refused(500, said(form, "")).message).not.toContain(form);
    }
  });

  test("long words are cut, and very long ones not read", () => {
    expect(refused(400, said("X", "a".repeat(10_000))).message.length).toBeLessThan(2_100);
    expect(refused(400, said("X", "a".repeat(1_048_576))).message.length).toBeLessThan(300);
  });
});

describe("the token endpoint", () => {
  test("a wrong ID or secret", () => {
    for (const [status, error] of [
      [401, "invalid_client"],
      [400, "invalid_client"],
      [400, "invalid_request"],
    ] as const) {
      const failure = tokenRefusalOf(status, { error, error_description: "x" }, "sql unity-catalog:read", FORMS);
      expect(failure.kind).toBe("authentication");
      expect(failure.message).toBe("Databricks refused the client ID or the secret of the service principal.");
    }
  });

  test("a scope it does not give", () => {
    const readOnly = tokenRefusalOf(400, { error: "invalid_scope" }, "sql:restricted-query", FORMS);
    expect(readOnly.kind).toBe("permission");
    expect(readOnly.message).toBe(
      "Databricks gave this service principal no token for read-only statements (scope sql:restricted-query). The secret may be limited to other scopes. Nothing was started.",
    );
    expect(tokenRefusalOf(400, { error: "invalid_scope" }, "sql unity-catalog:read", FORMS).message).toContain(
      "sql unity-catalog:read",
    );
  });

  test("another answer", () => {
    expect(tokenRefusalOf(503, undefined, "sql", FORMS)).toMatchObject({
      kind: "connection",
      facts: { passing: true },
    });
    expect(tokenRefusalOf(404, "<html>", "sql", FORMS).message).toContain("not Databricks'");
  });
});

describe("a statement that failed", () => {
  const failed = (message: string, more: object = {}, statement = "select 1", context: object = {}) =>
    failedStatement(
      { errorCode: undefined, message, sqlState: undefined, ...more },
      { statement, secretForms: FORMS, readOnlyPrincipal: false, ...context },
    );

  test("says the words without the statement that is repeated behind them", () => {
    const words =
      "\n[PARSE_SYNTAX_ERROR] Syntax error at or near 'INSER'. SQLSTATE: 42601 (line 2, pos 3)\n\n== SQL ==\nselect\n   INSER\n---^^^\n";
    const failure = failed(words, {}, "select\n   INSER");
    expect(failure.kind).toBe("query");
    expect(failure.message).toBe(
      "[PARSE_SYNTAX_ERROR] Syntax error at or near 'INSER'. SQLSTATE: 42601 (line 2, pos 3)",
    );
    expect(failure.facts).toMatchObject({ position: 11, sqlState: "42601" });
  });

  test("a place that is not in the text is left out", () => {
    for (const place of ["(line 3, pos 0)", "(line 1, pos 9)", "(line 0, pos 0)", "(line 99999999, pos 0)"]) {
      expect(failed(`[X] a ${place}`, {}, "select 1").facts.position).toBeUndefined();
    }
    expect(failed("[X] a (line 1, pos 0)", {}, "select 1").facts.position).toBe(1);
  });

  test.each([
    ["[INSUFFICIENT_PERMISSIONS] no SELECT", undefined, "permission"],
    ["[X] no", "42501", "permission"],
    ["[TABLE_OR_VIEW_NOT_FOUND] no", "42P01", "query"],
    ["[X] no", "not a state", "query"],
  ])("%s with SQLSTATE %s is %s", (message, sqlState, kind) => {
    expect(failed(message, { sqlState }).kind).toBe(kind as never);
  });

  test("a token for reads alone is said to be the reason", () => {
    for (const failure of [
      failed("[OP_NOT_SUPPORTED_READ_ONLY] x", { sqlState: "42KD1" }),
      failed("[OP_NOT_SUPPORTED_READ_ONLY] x SQLSTATE: 42KD1"),
    ]) {
      expect(failure.kind).toBe("permission");
      expect(failure.message).toStartWith("Databricks refused it: the token is for reads alone.");
    }
  });

  test("a function somebody defined, on a read-only connection of a service principal", () => {
    const message = "[INSUFFICIENT_PERMISSIONS] no EXECUTE";
    expect(failed(message, {}, "x", { readOnlyPrincipal: true }).message).toContain("functions somebody defined");
    expect(failed(message).message).not.toContain("functions somebody defined");
  });

  test("a time the service set", () => {
    expect(failed("too long", { errorCode: "DEADLINE_EXCEEDED" }).kind).toBe("timeout");
  });

  test("a result past what an answer holds", () => {
    for (const failure of [
      failed("too much", { errorCode: "RESOURCE_EXHAUSTED" }),
      failed("Inline result exceeds the limit"),
      failed("The result is larger than 25 MiB"),
    ]) {
      expect(failure.message).toContain("The statement ran and is billed. Select fewer rows or columns.");
    }
  });

  test("a function named inline is not one of them", () => {
    for (const sqlState of ["42K09", undefined]) {
      expect(failed("[DATATYPE_MISMATCH] Cannot resolve inline(a)", { sqlState }).message).not.toContain("billed");
    }
  });

  test("no words at all", () => {
    expect(failed("").message).toBe("The statement failed, and Databricks stated no reason.");
  });

  test("words with a credential in them are withheld", () => {
    for (const form of FORMS) expect(failed(`[X] ${form}`).message).not.toContain(form);
    // Also where it stands in the part that is cut.
    expect(failed(`[X] a\n== SQL ==\nselect '${TOKEN}'`).message).toBe("[X] a");
  });
});
