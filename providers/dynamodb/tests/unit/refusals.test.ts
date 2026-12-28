/** What each refusal of the API becomes, and that no credential and no key value a server repeats is in it. */
import { describe, expect, test } from "bun:test";
import { refusalOf, type RefusalContext } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { REFUSALS } from "../helpers/captures";
import { SECRET_ACCESS_KEY, SESSION_TOKEN } from "../helpers/credentials";
import { errorAnswer } from "../helpers/fake-server";

const CONTEXT: RefusalContext = {
  operation: "Scan",
  continues: false,
  writes: false,
  secretForms: secretForms([SECRET_ACCESS_KEY, SESSION_TOKEN]),
};

function refused(code: string, message = "the server's text", context: Partial<RefusalContext> = {}, status = 400) {
  const { kind, message: said } = refusalOf(status, errorAnswer(code, message).body, { ...CONTEXT, ...context });
  return { kind, said };
}

const AUTHENTICATION = [
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "IncompleteSignature",
  "IncompleteSignatureException",
  "MissingAuthenticationToken",
  "MissingAuthenticationTokenException",
  "InvalidClientTokenId",
];

describe("the code decides", () => {
  test.each(AUTHENTICATION)("%s is a refused key, and the server's text is not quoted", (code) => {
    const { kind, said } = refused(code, "The Canonical String for this request should have been 'POST x-amz-...'");
    expect(kind).toBe("authentication");
    expect(said).toStartWith("The server refused the access key.");
    expect(said).not.toContain("Canonical");
  });

  test("an expired token says so", () => {
    expect(refused("ExpiredTokenException")).toEqual({
      kind: "authentication",
      said: "The session token has expired. Enter new temporary credentials.",
    });
  });

  test("a refused permission names the operation and quotes the server", () => {
    expect(refused("AccessDeniedException", "SELECT access is denied")).toEqual({
      kind: "permission",
      said: "The server refused Scan for this key: SELECT access is denied",
    });
  });

  test.each([
    "ResourceNotFoundException",
    "ValidationException",
    "ValidationError",
    "SerializationException",
    "ConditionalCheckFailedException",
    "DuplicateItem",
    "DuplicateItemException",
    "ItemCollectionSizeLimitExceededException",
    "ReplicatedWriteConflictException",
    "TransactionConflictException",
  ])("%s is the statement's, in the server's words", (code) => {
    expect(refused(code)).toEqual({ kind: "query", said: "the server's text" });
  });

  test("an unknown operation is the server's lack, and for PartiQL says what to write", () => {
    expect(refused("UnknownOperationException", "", { operation: "DescribeLimits" })).toEqual({
      kind: "query",
      said: "This server does not know DescribeLimits.",
    });
    expect(refused("UnknownOperationException", "", { operation: "ExecuteStatement" })).toEqual({
      kind: "query",
      said: 'This server does not run PartiQL. Write a JSON request, such as {"Scan": {"TableName": "Orders", "Limit": 50}}.',
    });
  });

  test.each(["ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded"])(
    "%s says that nothing was sent again",
    (code) => {
      expect(refused(code, "Rate exceeded")).toEqual({
        kind: "database",
        said: "DynamoDB throttled the request: Rate exceeded. Nothing was sent again. Wait, or read less at once.",
      });
    },
  );

  test("a fault of the server is told by its status or its code", () => {
    expect(refused("Whatever", "broken", {}, 500)).toEqual({ kind: "database", said: "broken" });
    expect(refused("InternalServerError", "broken")).toEqual({ kind: "database", said: "broken" });
    expect(refused("ServiceUnavailable", "", {}, 503)).toEqual({ kind: "database", said: "ServiceUnavailable" });
  });

  test("a fault leaves a write unsure, and a throttled write was not carried out", () => {
    expect(refused("InternalFailure", "broken", { writes: true }).said).toContain("may have been carried out");
    expect(refused("ThrottlingException", "slow", { writes: true }).said).not.toContain("may have been carried out");
  });

  test("a code this package does not know is quoted with its text", () => {
    expect(refused("NewException", "new")).toEqual({ kind: "query", said: "NewException: new" });
  });
});

test("the text is read under either spelling, and a code without a namespace is read whole", () => {
  const said = (body: unknown) => refusalOf(400, body, CONTEXT).message;
  expect(said({ __type: "ValidationException", Message: "upper" })).toBe("upper");
  expect(said({ __type: "a#ValidationException", message: "lower" })).toBe("lower");
  expect(said({ __type: "a#ValidationException" })).toBe("ValidationException");
  expect(said({ __type: "a#ValidationException", message: 5 })).toBe("ValidationException");
});

test.each([
  undefined,
  null,
  [[]],
  "text",
  {},
  { __type: 5 },
  { __type: "" },
  { __type: "a b" },
  { message: "no type" },
])("an answer that names no error is not DynamoDB's: %j", (body) => {
  expect(refusalOf(502, body, CONTEXT)).toMatchObject({
    kind: "connection",
    message: "The answer is not one of the DynamoDB API. Check Host and Port.",
  });
});

test("a long text is cut", () => {
  expect(refused("ValidationException", "x".repeat(5_000)).said).toHaveLength(2_000);
});

describe("what a server repeats", () => {
  const base64 = Buffer.from(SECRET_ACCESS_KEY).toString("base64");
  const texts = [SECRET_ACCESS_KEY, SESSION_TOKEN, base64, encodeURIComponent(SESSION_TOKEN)];
  const codes = [
    ...AUTHENTICATION,
    "ExpiredTokenException",
    "AccessDeniedException",
    "ValidationException",
    "UnknownOperationException",
    "ThrottlingException",
    "InternalServerError",
    "NewException",
  ];

  test("a credential is in no sentence, in any of its forms", () => {
    for (const code of codes) {
      for (const text of texts) {
        expect(refused(code, `x${text}y`).said).not.toContain(text);
      }
    }
    const inCode = refusalOf(400, { __type: `a#${SECRET_ACCESS_KEY}`, message: "m" }, CONTEXT);
    expect(inCode.message).not.toContain(SECRET_ACCESS_KEY);
    // A token of a plain form could stand as the code itself.
    const plain = "PLAINTOKEN0123456789";
    const context = { ...CONTEXT, secretForms: secretForms([plain]) };
    for (const status of [400, 500]) {
      const { message, code } = refusalOf(status, { __type: `a#${plain}`, message: "m" }, context);
      expect(`${message} ${code}`).not.toContain(plain);
    }
  });

  test("a key the package goes on from is in no sentence", () => {
    for (const code of codes) {
      const { said } = refused(code, 'The provided starting key is invalid: {"customer":"PLANTED"}', {
        continues: true,
      });
      expect(said).not.toContain("PLANTED");
    }
    expect(refused("ValidationException", "PLANTED", { continues: true })).toEqual({
      kind: "query",
      said: "The server refused to go on from the page before (ValidationException). Run the statement again.",
    });
  });
});

describe("what the servers were captured to refuse", () => {
  const captured = (["local", "scylla"] as const).flatMap((server) =>
    Object.entries(REFUSALS[server]).map(([what, refusal]) => [server, what, refusal] as const),
  );
  const KINDS: Readonly<Record<string, string>> = {
    "a wrong secret": "authentication",
    "an unknown key": "authentication",
    "a role without the right to read": "permission",
    "a role without the right to write": "permission",
  };

  test.each(captured)("%s: %s", (_server, what, { operation, status, body }) => {
    const { kind, code, message } = refusalOf(status, body, { ...CONTEXT, operation: operation as never });
    expect(kind).toBe((KINDS[what] ?? "query") as never);
    expect(message).not.toMatch(/undefined|amazonaws|wrong signature|unknown-role/);
    if (kind !== "authentication" && code !== "UnknownOperationException") {
      const { message: spelled, Message = spelled } = body as Record<string, string>;
      expect(message).toContain(Message as string);
    }
  });

  test("a key the package goes on from is in no sentence, in either server's words", () => {
    for (const server of ["local", "scylla"] as const) {
      const { status, body } = REFUSALS[server]["a start key of another form"]!;
      expect(refusalOf(status, body, { ...CONTEXT, continues: true }).message).toBe(
        "The server refused to go on from the page before (ValidationException). Run the statement again.",
      );
    }
  });
});
