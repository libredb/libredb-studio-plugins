/** What each answer that is no success is told as. */
import { describe, expect, test } from "bun:test";
import type { SignIn } from "../../src/connection-options";
import { IcebergError, isOfOneAnswer } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import type { IcebergRequest } from "../../src/requests";

const PAGE = { pageToken: "", pageSize: 10 };
const TABLE: IcebergRequest = { name: "table", namespace: ["shop"], table: "orders", snapshots: "all" };
const VIEW: IcebergRequest = { name: "view", namespace: ["shop"], view: "big" };
const TABLES: IcebergRequest = { name: "tables", namespace: ["shop", "a.b"], ...PAGE };

interface Given {
  readonly status: number;
  readonly type?: string;
  readonly message?: string;
  readonly text?: string;
  readonly request?: IcebergRequest;
  readonly signIn?: SignIn["kind"];
}

function told({ status, type, message, text, request = TABLE, signIn = "token" }: Given) {
  const body = text === undefined ? { error: { message, type, code: status, stack: ["planted-stack"] } } : undefined;
  return refusalOf({ status, text: text ?? JSON.stringify(body), body }, request, {
    signIn,
    secretForms: ["the-secret-of-it"],
  });
}

const GONE = "does not exist, or this sign-in may not see it.";

test.each([
  [{ status: 404, type: "NoSuchTableException" }, "query", `The table shop.orders ${GONE}`],
  // The type decides where the status is another one.
  [{ status: 400, type: "NoSuchNamespaceException" }, "query", `The namespace shop ${GONE}`],
  [{ status: 404, type: "NoSuchViewException", request: VIEW }, "query", `The view shop.big ${GONE}`],
  [{ status: 404, type: "NoSuchNamespaceException", request: TABLES }, "query", `The namespace shop."a.b" ${GONE}`],
  [
    { status: 404, type: "NoSuchNamespaceException", request: { name: "namespaces", parent: ["x"], ...PAGE } },
    "query",
    `The namespace x ${GONE}`,
  ],
  [
    { status: 404, type: "NotFoundException", request: { ...TABLES, name: "views" } },
    "query",
    "This catalog does not list views.",
  ],
  [{ status: 403, type: "ForbiddenException" }, "permission", "This sign-in may not read this table."],
  [
    { status: 400, type: "BadRequestException", message: "No route for request: x" },
    "connection",
    "The catalog does not know this request.",
  ],
  [
    { status: 400, text: "<html>Ambiguous URI path separator</html>", request: { ...VIEW, view: "a/b" } },
    "query",
    "This catalog takes no name with such a sign in an address.",
  ],
  [
    { status: 400, text: "", request: { name: "namespaces", parent: ["a\\b"], ...PAGE } },
    "query",
    "This catalog takes no name with such a sign in an address.",
  ],
  [
    { status: 400, type: "ValidationException", message: "Bad page" },
    "query",
    "The catalog does not take this request: Bad page.",
  ],
  [{ status: 503, text: "" }, "database", "The catalog takes no request at this moment. Run it again later."],
  [{ status: 500, text: "" }, "database", "The catalog failed without a word."],
  [{ status: 500, type: "RuntimeException", message: "It broke" }, "database", "It broke."],
  [
    { status: 302, text: "" },
    "connection",
    "The answer is not one of an Iceberg REST catalog. Check Host, Port and Path prefix.",
  ],
  [
    { status: 400, text: "nonsense" },
    "connection",
    "The answer is not one of an Iceberg REST catalog. Check Host, Port and Path prefix.",
  ],
] as const)("%j", (given, kind, message) => {
  const error = told(given as Given);
  expect({ kind: error.kind, message: error.message }).toEqual({ kind, message });
  expect(error.facts.status).toBe(given.status);
});

describe("a sign-in that is refused", () => {
  test.each([
    ["none", "The catalog asks for a sign-in. Choose one under Sign-in."],
    ["token", "The catalog refused the token: it is wrong or has expired."],
    [
      "oauth",
      "The catalog refused the token that the sign-in gave. Check Scope, and whether this catalog takes the tokens of Token URL.",
    ],
    ["sigv4", "The catalog refused the signature. Check the secret access key, Region and this machine's clock."],
  ] as const)("is told for what it is: %s", (signIn, message) => {
    expect(told({ status: 401, text: "", signIn })).toMatchObject({ kind: "authentication", message });
  });

  test("a wrong signature may be a 403", () => {
    const message = "The request signature we calculated does not match";
    expect(told({ status: 403, type: "ForbiddenException", message, signIn: "sigv4" }).kind).toBe("authentication");
    expect(told({ status: 403, type: "ForbiddenException", message, signIn: "token" }).kind).toBe("permission");
  });

  test("says to look at the address where no catalog's words came", () => {
    expect(told({ status: 403, text: "<Error><Code>AccessDenied</Code></Error>" }).message).toEndWith(
      "The answer is not in the words of an Iceberg REST catalog, so check Host, Port and Path prefix too.",
    );
  });
});

test("the server's words are quoted without a secret, a stack or a hidden sign, and not without end", () => {
  const quoted = (message: string) => told({ status: 500, type: "X", message }).message;
  expect(quoted("it was the-secret-of-it")).not.toContain("the-secret-of-it");
  expect(quoted("a\u202eb")).toBe("a\\u202eb.");
  expect(quoted("x".repeat(100_000)).length).toBeLessThan(2_100);
  expect(quoted("x")).not.toContain("planted-stack");
  expect(told({ status: 404, type: "NoSuchTableException", message: "the-secret-of-it" }).message).not.toContain(
    "secret",
  );
});

describe("an address in the server's words", () => {
  const quoted = (message: string) => told({ status: 500, type: "X", message }).message;

  test.each([
    ["Failed to open https://lake.example/v1.json?sv=2025&sig=planted%3D", "Failed to open (withheld)."],
    ["error for url (s3://key:planted@bucket/v1.json), twice", "error for url ((withheld) twice."],
    ["No driver for jdbc:postgresql://db:5432/lake?user=a&password=planted", "No driver for jdbc:(withheld)."],
    [`${"x".repeat(1_970)} s3://key:${"planted".repeat(20)}@bucket/v1.json`, `${"x".repeat(1_970)} (withheld).`],
  ])("is withheld where it has a query or a password: %#", (message, sentence) => {
    expect(quoted(message)).toBe(sentence);
  });

  test("is quoted where it has neither", () => {
    const message = "Location does not exist: abfss://lake@account.dfs.core.windows.net/shop/orders/v3.json";
    expect(quoted(message)).toBe(`${message}.`);
  });
});

test("a refusal of one thing leaves the others of a call standing", () => {
  const isOne = (given: Given) => isOfOneAnswer(told(given));
  expect(isOne({ status: 403 })).toBe(true);
  expect(isOne({ status: 500, type: "RuntimeException", message: "a" })).toBe(true);
  expect(isOne({ status: 400, text: "", request: { name: "namespace", namespace: ["a\\b"] } })).toBe(true);
  expect(isOne({ status: 400, type: "BadRequestException", message: "Not this one" })).toBe(true);
  expect(isOne({ status: 400, text: "" })).toBe(false);
  expect(isOne({ status: 500, text: "" })).toBe(false);
  expect(isOne({ status: 503, text: "" })).toBe(false);
  expect(isOfOneAnswer(new IcebergError("byte-budget-refusal", "large"))).toBe(true);
  expect(isOfOneAnswer(new Error("defect"))).toBe(false);
});
