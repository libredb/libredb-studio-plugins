/** What each refusal of the server becomes: its kind, what it says to do, and that it never shows a credential. */
import { describe, expect, test } from "bun:test";
import { refusalOf } from "../../src/refusals";
import { secretForms } from "../../src/server-text";
import { SECRET_ACCESS_KEY, SESSION_TOKEN } from "../helpers/credentials";

const forms = secretForms([SECRET_ACCESS_KEY, SESSION_TOKEN]);
const refused = (code: string, Message?: string, status = 400) =>
  refusalOf(status, { __type: code, Message }, { operation: "StartQueryExecution", secretForms: forms });

describe("the kind and the words", () => {
  test.each([
    [
      "UnrecognizedClientException",
      "authentication",
      "AWS does not know this access key: the words. Check Access key ID and that the key is active.",
    ],
    [
      "InvalidSignatureException",
      "authentication",
      "AWS refused the signature: the words. Check Secret access key, Region and this machine's clock.",
    ],
    ["ExpiredTokenException", "authentication", "The temporary credentials have expired. Enter new ones."],
    ["AccessDeniedException", "permission", "the words."],
    ["InvalidRequestException", "query", "the words"],
    ["MetadataException", "query", "the words"],
    ["SomethingNewException", "query", "SomethingNewException: the words"],
    ["InternalServerException", "connection", "Athena could not answer: the words."],
    ["UnknownOperationException", "connection", "The server's answer is not Athena's. Check Host and Port."],
  ])("%s is %s", (code, kind, message) => {
    expect(refused(code, "the words")).toMatchObject({ kind, message });
    // The prefix older services write before a name, and the one a header writes behind it.
    expect(refused(`com.amazonaws.athena#${code}`, "the words")).toMatchObject({ kind, message });
  });

  test("a refusal without words says its name", () => {
    expect(refused("InvalidRequestException").message).toBe("InvalidRequestException");
    expect(refused("SomethingNewException", "").message).toBe("SomethingNewException");
  });

  test("the name in the header stands in for one the body lacks, and an answer without either is not Athena's", () => {
    const context = { operation: "ListDatabases", secretForms: [] } as const;
    const errorType = "AccessDeniedException:http://internal.amazon.com/coral/";
    expect(refusalOf(400, { message: "no." }, { ...context, errorType })).toMatchObject({
      kind: "permission",
      message: "This key may not list databases. Allow athena:ListDatabases and glue:GetDatabases. no.",
    });
    for (const body of [undefined, null, [], "text", {}, { __type: 4 }, { __type: "a b" }]) {
      expect(refusalOf(400, body, context).message).toStartWith("The server's answer is not Athena's.");
    }
  });
});

test("a signature's refusal shows its first line, since the lines behind it repeat the signed request", () => {
  const words = "The signature does not match.\n\nThe Canonical String for this request should have been\n'POST\n/";
  expect(refused("InvalidSignatureException", words).message).toBe(
    "AWS refused the signature: The signature does not match. Check Secret access key, Region and this machine's clock.",
  );
});

test("no refusal shows a credential, in whatever form the server repeats it", () => {
  const codes = ["InvalidSignatureException", "InvalidRequestException", "AccessDeniedException", "InternalFailure"];
  const planted = [SECRET_ACCESS_KEY, SESSION_TOKEN].flatMap((secret) => [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64"),
    Buffer.from(`x${secret}`).toString("base64"),
    JSON.stringify({ secret }).replaceAll("/", "\\/"),
  ]);
  for (const code of [...codes, "UnrecognizedClientException", "SomethingNewException", "ThrottlingException"]) {
    for (const form of planted) {
      const { message } = refused(code, `first line\nand ${form} in it`);
      expect(message).toContain("withheld");
      expect(message).not.toContain(form);
    }
  }
});

test("a long text of the server is cut, and one too long to be read is left out", () => {
  expect(refused("InvalidRequestException", "x".repeat(60_000)).message).toHaveLength(2_000);
  expect(refused("InvalidRequestException", "x".repeat(70_000)).message).toContain("left out");
});
