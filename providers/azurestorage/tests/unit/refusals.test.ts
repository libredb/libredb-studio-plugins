/** What each refusal of the three services becomes, captured of the emulator and as Microsoft documents its codes. */
import { describe, expect, test } from "bun:test";
import type { SignIn } from "../../src/connection-options";
import { type RefusalContext, refusalOf } from "../../src/refusals";
import type { AzureRequest } from "../../src/requests";
import { readSas } from "../../src/sas";
import { secretForms } from "../../src/server-text";
import { bodyOf, type CaptureName, CAPTURES } from "../helpers/captures";
import { ACCOUNT, KEY, SAS, SIGNATURE, TOKEN } from "../helpers/credentials";
import { refusalXml } from "../helpers/fake-azure";

const BY_KEY: SignIn = { method: "key", key: Buffer.from(KEY, "base64") };
const sas = (text = SAS): SignIn => ({ method: "sas", sas: readSas(text, undefined) });
const BY_TOKEN: SignIn = { method: "token", token: TOKEN };
const BY_APPLICATION: SignIn = {
  method: "application",
  authority: "login.example",
  tenantId: "t",
  clientId: "c",
  secret: "s",
};

const context = (request: AzureRequest, of: Partial<RefusalContext> = {}): RefusalContext => ({
  request,
  signIn: BY_KEY,
  account: ACCOUNT,
  emulator: true,
  opening: false,
  secretForms: secretForms([KEY, SIGNATURE, TOKEN]),
  ...of,
});

/** The failure for a refusal of Azure's own form. */
function refused(status: number, code: string, request: AzureRequest, of: Partial<RefusalContext> = {}, message = "") {
  const { headers, body } = refusalXml(status, code, message);
  const given = { status, headers: new Map(Object.entries(headers as object)), body: Buffer.from(String(body)) };
  return refusalOf(given, context(request, of));
}

/** The failure for a captured one. */
function replayed(name: CaptureName, of: Partial<RefusalContext> = {}) {
  const capture = CAPTURES[name];
  const given = { status: capture.status, headers: new Map(Object.entries(capture.headers)), body: bodyOf(capture) };
  return refusalOf(given, context(capture.request, of));
}

const CONTAINERS: AzureRequest = { row: "containers", count: 1 };
const BLOBS: AzureRequest = { row: "blobs", container: "reports", count: 1 };
const BYTES: AzureRequest = { row: "bytes", container: "reports", blob: "a\u202Eb", from: 0, to: 1, etag: "0x1" };
const ENTITIES: AzureRequest = { row: "entities", table: "orders", count: 1 };
const PEEK: AzureRequest = { row: "peek", queue: "jobs", count: 1 };
const FILTER =
  "A text stands in single quotes, a whole number of 64 bits ends in L, a time is datetime'2027-01-01T00:00:00Z' and an id guid'...'. There is no wildcard.";
const NETWORK =
  "The server did not let this request in. Either the account's network rules keep this machine's address out, or the";

describe("the emulator's refusals", () => {
  test.each<[CaptureName, Partial<RefusalContext>, string, string]>([
    ["wrong key for blobs", { opening: true }, "authentication", `${NETWORK} account key is wrong.`],
    ["wrong key for tables", {}, "permission", `${NETWORK} account key is wrong.`],
    [
      "wrong key for queues",
      {},
      "authentication",
      `The server refused the account key. Check that it is a key of the account ${ACCOUNT}, and that this machine's clock is right: a request more than 15 minutes off is refused.`,
    ],
    [
      "no right to list",
      { signIn: sas() },
      "permission",
      "This sign-in may not list containers. The SAS needs the permission l and the resource type s.",
    ],
    ["no right to the service", { signIn: sas() }, "permission", "This SAS is not for tables."],
    [
      "no right to the kind",
      { signIn: sas() },
      "permission",
      "This SAS may not list containers: its resource types (srt) leave that out.",
    ],
    [
      "no right to the container",
      { signIn: sas() },
      "permission",
      "This sign-in may not read the properties of a container. The SAS needs to be one of the account, with the permission r and the resource type c.",
    ],
    ["no container", {}, "query", "The container nothere does not exist."],
    ["no blob", {}, "query", "The blob nothere does not exist."],
    ["no table", {}, "query", "The table nothere does not exist."],
    ["no queue", {}, "query", "The queue nothere does not exist."],
    ["a filter nobody reads", {}, "query", `The query condition specified in the request is invalid. ${FILTER}`],
    ["an include nobody knows", {}, "query", "The server did not take the form of this request."],
    ["bytes of another state", {}, "query", "The blob changed while it was read."],
    [
      "bytes of the archive",
      {},
      "query",
      "This blob is archived. It can be read after it was moved to another tier, which takes hours.",
    ],
  ])("%s", (name, of, kind, sentence) => {
    expect(replayed(name, of)).toMatchObject({ kind, message: sentence, status: CAPTURES[name].status });
  });
});

describe("the refusals Microsoft documents", () => {
  test.each<[number, string, AzureRequest, Partial<RefusalContext>, string, string]>([
    [
      403,
      "AuthorizationPermissionMismatch",
      ENTITIES,
      { signIn: BY_APPLICATION },
      "permission",
      "This sign-in may not read entities. The application needs the role Storage Table Data Reader.",
    ],
    [
      403,
      "AuthorizationPermissionMismatch",
      CONTAINERS,
      { signIn: BY_TOKEN },
      "permission",
      "This sign-in may not list containers. The person or application behind the token needs the role Storage Blob Data Reader on the account.",
    ],
    [403, "SomethingNew", PEEK, {}, "permission", "This sign-in may not read messages."],
    [
      403,
      "AuthorizationProtocolMismatch",
      BLOBS,
      { signIn: sas() },
      "permission",
      "This SAS is for HTTPS alone. Choose an SSL mode under SSL / TLS.",
    ],
    [
      403,
      "AuthorizationSourceIPMismatch",
      BLOBS,
      { signIn: sas() },
      "permission",
      "This SAS is not for this machine's address.",
    ],
    [
      403,
      "KeyBasedAuthenticationNotPermitted",
      BLOBS,
      {},
      "permission",
      "This account takes no account key and no SAS made with one. Sign in with an Entra application or an access token.",
    ],
    [403, "AccountIsDisabled", BLOBS, {}, "permission", "The account is disabled, or reads are turned off for it."],
    [
      401,
      "InvalidAuthenticationInfo",
      BLOBS,
      { signIn: BY_TOKEN },
      "authentication",
      "The server refused the access token. It works for about an hour and must be one for https://storage.azure.com/.",
    ],
    [
      403,
      "AuthenticationFailed",
      BLOBS,
      { signIn: BY_APPLICATION },
      "authentication",
      "The server refused the application's token. Check that Tenant ID is the directory the account belongs to.",
    ],
    [
      404,
      "ResourceNotFound",
      CONTAINERS,
      { opening: true },
      "connection",
      `The server does not know the account ${ACCOUNT}. Check Account name.`,
    ],
    [404, "ResourceNotFound", ENTITIES, {}, "query", "The server has nothing under this name."],
    [404, "BlobNotFound", BYTES, {}, "query", "The blob a\\u202eb does not exist."],
    [
      409,
      "BlobBeingRehydrated",
      BYTES,
      {},
      "query",
      "This blob is on its way out of the archive and cannot be read yet.",
    ],
    [
      409,
      "BlobUsesCustomerSpecifiedEncryption",
      BYTES,
      {},
      "query",
      "This blob is encrypted with a key of its own, which the connection does not have.",
    ],
    [409, "ContainerBeingDeleted", BLOBS, {}, "query", "The container reports is being deleted."],
    [409, "QueueBeingDeleted", PEEK, {}, "query", "The queue jobs is being deleted."],
    [
      503,
      "ServerBusy",
      BLOBS,
      {},
      "database",
      "The account is busy and turned the request away. Run it again in a moment.",
    ],
    [
      429,
      "TooMany",
      BLOBS,
      {},
      "database",
      "The account is busy and turned the request away. Run it again in a moment.",
    ],
    [500, "OperationTimedOut", ENTITIES, {}, "timeout", "The server stopped this request after its time. Narrow it."],
    [500, "InternalError", BLOBS, {}, "database", "The server failed without a word."],
    [400, "OutOfRangeInput", BLOBS, {}, "query", "The server did not take the form of this request."],
    [400, "InvalidInput", ENTITIES, {}, "query", "The server did not take the form of this request."],
  ])("%d %s for %j", (status, code, request, of, kind, sentence) => {
    expect(refused(status, code, request, of)).toMatchObject({ kind, message: sentence, code, status });
  });

  test("a SAS that is over or not yet begun says when", () => {
    const at = (times: string) =>
      refused(403, "AuthenticationFailed", BLOBS, { signIn: sas(`${SAS}${times}`) }).message;
    const HEAD =
      "The server refused the SAS. It may have been changed, be over, or be signed with a key that was renewed.";
    expect(at("")).toBe(HEAD);
    expect(at("&st=2098-01-01T00:00:00Z")).toBe(`${HEAD} It begins at 2098-01-01T00:00:00Z.`);
    const over = { signIn: sas(SAS.replace("2099", "2026")) };
    expect(refused(403, "AuthenticationFailed", BLOBS, over).message).toBe(`${HEAD} It ended at 2026-01-01T00:00:00Z.`);
    expect(refused(403, "AuthorizationFailure", BLOBS, over).message).toBe(
      `${NETWORK} SAS is wrong. It ended at 2026-01-01T00:00:00Z.`,
    );
  });
});

describe("what the service says itself", () => {
  test("is quoted up to its own numbers, and no more than one reads", () => {
    expect(refused(400, "Odd", BLOBS, {}, "One of the values is wrong.\nIt is this one.").message).toBe(
      "One of the values is wrong.",
    );
    expect(refused(500, "Odd", BLOBS, {}, "a\u202Eb").message).toBe("a\\u202eb");
    expect(refused(400, "Odd", BLOBS, {}, "x".repeat(3_000)).message).toBe(`${"x".repeat(2_000)}...`);
  });

  test("is never quoted of a refused sign-in", () => {
    for (const status of [401, 403]) {
      for (const code of ["AuthenticationFailed", "AuthorizationFailure", "AuthorizationPermissionMismatch", "New"]) {
        const { message } = refused(status, code, BLOBS, {}, "The MAC signature found was not the one computed.");
        expect(message).not.toContain("MAC");
      }
    }
  });

  test("is left out where it repeats the secret", () => {
    for (const secret of [KEY, SIGNATURE, encodeURIComponent(SIGNATURE), TOKEN, TOKEN.split(".")[1]]) {
      expect(refused(400, "Odd", BLOBS, {}, `this: ${secret}`).message).toStartWith("(the server's text was withheld");
    }
  });

  test("is not read from a body that is too long, or is none of a service", () => {
    for (const body of [
      Buffer.alloc(65_537, 120),
      Buffer.from("<html></html>"),
      Buffer.from("[1]"),
      Buffer.from("{}"),
    ]) {
      expect(refusalOf({ status: 500, headers: new Map(), body }, context(BLOBS)).message).toBe(
        "The server failed without a word.",
      );
    }
  });
});

describe("the first request meets", () => {
  const opening = { opening: true };
  test("another server", () => {
    const page = { status: 404, headers: new Map([["server", "nginx"]]), body: Buffer.from("<html></html>") };
    for (const [request, service] of [
      [CONTAINERS, "blob"],
      [{ row: "tables", count: 1 }, "table"],
      [{ row: "queues", count: 1 }, "queue"],
    ] as const) {
      expect(refusalOf(page, context(request, opening))).toMatchObject({
        kind: "connection",
        message: `The server's answer is not one of Azure's ${service} service. Check Host and Port.`,
      });
    }
  });

  test("a sign-in that reaches one resource, and says where to name it", () => {
    const end = "Where it reaches one container, table or queue, name that under Only this resource.";
    const said = (code: string, given: Partial<RefusalContext>) =>
      refusalOf(
        { status: 403, headers: new Map([["x-ms-error-code", code]]), body: Buffer.alloc(0) },
        context(CONTAINERS, given),
      ).message;
    expect(said("AuthorizationPermissionMismatch", { ...opening, signIn: BY_APPLICATION })).toEndWith(end);
    expect(said("AuthorizationResourceTypeMismatch", { ...opening, signIn: sas() })).toEndWith(end);
    expect(said("AuthorizationPermissionMismatch", { signIn: BY_APPLICATION })).not.toContain(end);
    expect(said("AuthorizationPermissionMismatch", opening)).not.toContain(end);
  });

  test("an account of Azure under a name of its own", () => {
    const { headers, body } = refusalXml(400, "InvalidQueryParameterValue");
    const named = new Map([...Object.entries(headers as Record<string, string>), ["server", "Windows-Azure-Blob/1.0"]]);
    const given = { status: 400, headers: named, body: Buffer.from(String(body)) } as const;
    expect(refusalOf(given, context(CONTAINERS, opening))).toMatchObject({
      kind: "connection",
      message:
        "The blob service of Azure answered, and not for this account. Enter the account's own address as Host, such as myaccount.blob.core.windows.net.",
    });
  });
});
