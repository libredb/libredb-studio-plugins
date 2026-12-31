/** What a refusal of the server is thrown as, and what of its text a sentence quotes. */
import { describe, expect, test } from "bun:test";
import type { OperationName } from "../../src/operations";
import { failedStatement, refusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import failures from "../fixtures/failures.json" with { type: "json" };
import { PASSWORD } from "../helpers/credentials";

const said = (
  status: number,
  body: unknown,
  operation: OperationName = "top",
  { typedToken = false, forms = [] as readonly string[] } = {},
) => {
  const { kind, message } = refusalOf(status, body, { operation, typedToken, secretForms: forms });
  return [kind, message];
};

describe("an answer that is no success", () => {
  test.each([
    [401, undefined, "login", "authentication", "Dremio refused the user or the password. A user of a single sign-on needs an access token."],
    [401, undefined, "top", "authentication", "Dremio refused the login of this connection. Connect again."],
    [403, { errorMessage: "No User Available" }, "login", "authentication", "This Dremio server has no user yet. Open its console once and make the first one."],
    [403, { errorMessage: "User may not see this" }, "entry", "permission", "User may not see this"],
    [403, undefined, "entry", "permission", "Dremio does not allow this user what was asked for."],
    [404, { errorMessage: "Could not find a job" }, "job", "query", "Dremio no longer holds this job. It keeps results for one day."],
    [404, { errorMessage: "Could not find entity" }, "entry", "query", "Could not find entity"],
    [404, undefined, "entry", "connection", "The server at this address did not answer as Dremio does. Check Host and Port."],
    [404, { errorMessage: "x" }, "top", "connection", "The server at this address did not answer as Dremio does. Check Host and Port."],
    [429, undefined, "top", "query", "Dremio takes no more requests at the moment. Wait a little."],
    [429, undefined, "start", "query", "Dremio takes no more requests at the moment. Nothing was run."],
    [403, { errorMessage: "User is not allowed" }, "start", "permission", "User is not allowed"],
    [500, { errorMessage: "", moreInfo: "a source is away" }, "entry", "connection", "Dremio could not answer: a source is away."],
    [431, undefined, "top", "connection", "The server answered with HTTP status 431: the request is longer than it takes, as it is with a long token. Check the token, and Host and Port."],
    [431, undefined, "start", "connection", "The server answered with HTTP status 431: the request is longer than it takes, as it is with a long token. Check the token, and Host and Port. The statement may have been started. Look at Jobs in Dremio before you run it again."],
    [414, undefined, "start", "connection", "The server answered with HTTP status 414. The server at this address did not answer as Dremio does. Check Host and Port. The statement may have been started. Look at Jobs in Dremio before you run it again."],
    [502, undefined, "top", "connection", "Dremio could not answer: HTTP status 502."],
    [503, undefined, "start", "connection", "Dremio answered that it is not available. The statement may have been started. Look at Jobs in Dremio before you run it again."],
    [400, { message: "Host does not match SNI" }, "top", "connection", "The server's certificate does not hold the name in Host. Use the name the certificate was made for."],
    [400, { message: "something else" }, "top", "connection", "The server answered with HTTP status 400. The server at this address did not answer as Dremio does. Check Host and Port."],
    [400, { errorMessage: "limit can not exceed 500 rows", stackTrace: ["at a.b"] }, "results", "query", "limit can not exceed 500 rows"],
  ] as const)("%d %j of %s", (status, body, operation, kind, message) => {
    expect(said(status, body, operation)).toEqual([kind, message]);
  }); // prettier-ignore

  test("of a typed token says what may be wrong with it", () => {
    expect(said(401, undefined, "top", { typedToken: true })).toEqual([
      "authentication",
      "Dremio refused the token. It may be wrong or expired, or personal access tokens are switched off on this server.",
    ]);
  });
});

describe("the server's words", () => {
  const forms = secretForms([PASSWORD]);

  test("that hold a credential in any form are withheld whole", () => {
    for (const form of forms) {
      for (const [status, body] of [
        [400, { errorMessage: `before ${form} behind` }],
        [500, { moreInfo: form }],
      ] as const) {
        const [, message] = said(status, body, "entry", { forms });
        expect(message).not.toContain(form);
        expect(message).toContain("withheld");
      }
      expect(failedStatement(`a ${form} b`, "SELECT 1", forms).message).toContain("withheld");
    }
  });

  test("are cut at 2,000 characters, however long they are", () => {
    const { message } = failedStatement("word ".repeat(1_000_000), "SELECT 1", []);
    expect(message.length).toBeLessThanOrEqual(2_000);
    expect(message).toStartWith("word word");
  });
});

describe("a statement that failed", () => {
  test.each(failures.failures)("$shown", ({ errorMessage, shown }) => {
    expect(failedStatement(errorMessage, "SELECT 1", []).message).toBe(shown);
  });

  test("keeps the reason and its id, and not the trace behind them", () => {
    const text =
      "FUNCTION ERROR: Failed to cast the string a\n\nSqlOperatorImpl PROJECT\nLocation 0:0:5\n[Error Id: 219a47b8-20cc-4a4d-bfef-d21301ae4a53 on host:0]\n\n  (java.lang.X) at com.a.B(C.java:1)\n";
    expect(failedStatement(text, "SELECT 1", []).message).toBe(
      "FUNCTION ERROR: Failed to cast the string a\n[Error Id: 219a47b8-20cc-4a4d-bfef-d21301ae4a53]",
    );
    expect(failedStatement("a [Error Id: 219a47b8-20cc-4a4d ]", "SELECT 1", []).message).toBe(
      "a [Error Id: 219a47b8-20cc-4a4d ]",
    );
  });

  test("without a reason says so, and one that may not is a permission", () => {
    for (const text of ["", "\n\n at a.b", undefined, 1]) {
      expect(failedStatement(text, "SELECT 1", []).message).toBe("The statement failed, and Dremio stated no reason.");
    }
    expect(failedStatement("PERMISSION ERROR: Access denied reading dataset", "SELECT 1", []).kind).toBe("permission");
    expect(failedStatement("A PERMISSION ERROR", "SELECT 1", []).kind).toBe("query");
  });

  test.each([
    ["SELECT\nFORM", "line 2, column 1", 8],
    ["SELECT\r\nFORM", "line 2, column 2", 10],
    ["SELECT\rFORM", "line 2, column 1", 8],
    ["\tFORM", "line 1, column 2", 2],
    ["'\u{1f600}' x", "line 1, column 6", 6],
    ["SELECT", "line 1, column 7", undefined],
    ["SELECT", "line 2, column 1", undefined],
    ["SELECT", "line 0, column 1", undefined],
    ["SELECT", "line 1, column 0", undefined],
    ["SELECT", "line 99999999, column 1", undefined],
  ])("%j has its fault at %s", (statement, words, position) => {
    expect(failedStatement(`Encountered "x" at ${words}.`, statement, []).facts.position).toBe(position as number);
  });
});
