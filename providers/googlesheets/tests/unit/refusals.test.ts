/** Each refusal of Google's as the package words it, and what of Google's own text never leaves it. */
import { describe, expect, test } from "bun:test";
import { notGoogle, refusalOf, tokenRefusalOf } from "../../src/refusals";
import { CLIENT_EMAIL, KEY_ID, SPREADSHEET_ID } from "../helpers/credentials";
import { googleError, quotaError } from "../helpers/fake-google-sheets";

type Answered = { status: number; body: unknown };
const read = (
  instead: unknown,
  operation: "about" | "alive" | "block" | "heads" = "block",
  retryAfter: string | null = null,
) => {
  const { status, body } = instead as Answered;
  return refusalOf(operation, { status, body, retryAfter });
};
const words = (instead: unknown, ...more: [("about" | "alive" | "block" | "heads")?, (string | null)?]) => {
  const { kind, message } = read(instead, ...more);
  return [kind, message];
};
const NOT_GOOGLE = ["connection", notGoogle().message];

describe("a refusal of the Sheets API", () => {
  test.each([
    [googleError(401, "UNAUTHENTICATED"), "authentication", "Google refused the token right after a new sign-in."],
    [
      googleError(403, "PERMISSION_DENIED"),
      "permission",
      "The spreadsheet is not shared with this service account. Open it in Google Sheets, choose Share, and add the client_email of the key file as Viewer.",
    ],
    [
      googleError(403, "PERMISSION_DENIED", { reason: "SERVICE_DISABLED" }),
      "permission",
      "The Google Sheets API is not enabled in the project of this service account. Enable it in the Google Cloud console and wait some minutes.",
    ],
    [
      googleError(403, "PERMISSION_DENIED", { reason: "CONSUMER_SUSPENDED" }),
      "permission",
      "Google has suspended the project of this service account. Look at the project in the Google Cloud console.",
    ],
    [
      googleError(403, "PERMISSION_DENIED", { reason: "BILLING_DISABLED" }),
      "permission",
      "Billing is off in the project of this service account. Turn it on in the Google Cloud console.",
    ],
    [
      googleError(403, "PERMISSION_DENIED", { reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }),
      "permission",
      "Google says that the token of this key lacks the scope to read spreadsheets.",
    ],
    [
      googleError(403, "PERMISSION_DENIED", { reason: "MADE_UP" }),
      "permission",
      "Google refused this for a reason that LibreDB Studio does not know. Check that the spreadsheet is shared with the client_email of the key file, then look at the project in the Google Cloud console.",
    ],
    [
      googleError(404, "NOT_FOUND"),
      "connection",
      "Google knows no spreadsheet with this id. Copy the address again. A document of another kind cannot be read.",
    ],
    [
      googleError(400, "FAILED_PRECONDITION"),
      "connection",
      "This file is not a Google spreadsheet, perhaps an Excel file kept in Drive. Open it and choose File, Save as Google Sheets.",
    ],
    [googleError(400, "INVALID_ARGUMENT"), "query", "Google refused the request (400)."],
    [
      googleError(500, "INTERNAL"),
      "connection",
      "Google Sheets did not answer in time or is not available. A sheet with many formulas can cause it: read fewer columns or rows.",
    ],
    [
      { status: 503, body: undefined },
      "connection",
      "Google Sheets did not answer in time or is not available. A sheet with many formulas can cause it: read fewer columns or rows.",
    ],
  ])("%j", (instead, kind, message) => {
    expect(words(instead)).toEqual([kind, message]);
  });

  test("of `about` with 400 says that the file cannot be read", () => {
    for (const operation of ["about", "alive"] as const) {
      expect(words(googleError(400, "INVALID_ARGUMENT"), operation)).toEqual([
        "connection",
        "This file cannot be read as a spreadsheet.",
      ]);
    }
  });

  test("of a range alone may come from a sheet that is gone", () => {
    expect(read(googleError(400, "INVALID_ARGUMENT")).facts.stale).toBe(true);
    expect(read(googleError(400, "FAILED_PRECONDITION")).facts.stale).toBeUndefined();
    expect(read(googleError(401, "UNAUTHENTICATED")).facts.tokenRefused).toBe(true);
  });

  test.each([
    [{ status: 418, body: {} }],
    [{ status: 403, body: undefined }],
    [{ status: 404, body: { message: "Not here" } }],
    [{ status: 501, body: { error: { status: "UNIMPLEMENTED" } } }],
    [{ status: 204, body: undefined }],
  ])("that is not one of Google's is said to be none: %j", (instead) => {
    expect(words(instead)).toEqual(NOT_GOOGLE);
  });
});

describe("a used up quota", () => {
  const PER_USER =
    "Google's reads for this service account are used up for this minute: 60, shared by every connection that uses its key. Nothing is broken. Wait a minute and run the request again.";

  test("of the account says how many reads a minute there are", () => {
    expect(words(quotaError())).toEqual(["query", PER_USER]);
    expect(words(quotaError("300"))).toEqual(["query", PER_USER.replace("60", "300")]);
    expect(words(quotaError("a lot"))).toEqual(["query", PER_USER]);
  });

  test("of the project, or of nobody that is named, says so", () => {
    const project =
      "Google's reads for this project are used up for this minute. Wait a minute and run the request again.";
    const metadata = { quota_limit: "ReadRequestsPerMinutePerProject", quota_limit_value: "300" };
    expect(words(googleError(429, "RESOURCE_EXHAUSTED", { reason: "RATE_LIMIT_EXCEEDED", metadata }))).toEqual([
      "query",
      project,
    ]);
    expect(words({ status: 429, body: undefined })).toEqual(["query", project]);
  });

  test("says the seconds Google asks to wait, where it is a number of them", () => {
    const said = (retryAfter: string) => words(quotaError(), "block", retryAfter)[1];
    expect(said("17")).toContain("Wait 17 seconds and");
    expect(said("1")).toContain("Wait 1 second and");
    for (const other of ["0", "3601", "-5", "1.5", "Wed, 30 Dec 2026 09:00:00 GMT"]) {
      expect(said(other)).toContain("Wait a minute and");
    }
  });
});

describe("a refusal of the sign-in", () => {
  const token = (error: unknown, error_description?: string, status = 400) => {
    const { kind, message, facts } = tokenRefusalOf({ status, body: { error, error_description } });
    return [kind, message, facts.code];
  };

  test.each([
    [
      "invalid_grant",
      "Invalid JWT Signature.",
      "authentication",
      "Google refused the key. It may have been deleted, or its service account.",
    ],
    [
      "invalid_grant",
      undefined,
      "authentication",
      "Google refused the key. It may have been deleted, or its service account.",
    ],
    [
      "invalid_grant",
      "Token must be a short-lived token. Check your iat and exp values in the JWT claim.",
      "authentication",
      "Google refused the sign-in because of its time. Check the clock of the Studio server.",
    ],
    [
      "disabled_client",
      undefined,
      "authentication",
      "Google does not accept this service account. It may be disabled.",
    ],
    ["invalid_client", undefined, "authentication", "Google does not accept this service account. It may be disabled."],
    [
      "unauthorized_client",
      undefined,
      "authentication",
      "Google does not accept this service account. It may be disabled.",
    ],
    ["access_denied", undefined, "permission", "A rule of the organisation does not allow this sign-in."],
    ["admin_policy_enforced", undefined, "permission", "A rule of the organisation does not allow this sign-in."],
    ["org_internal", undefined, "permission", "A rule of the organisation does not allow this sign-in."],
  ])("%s, %s", (error, description, kind, message) => {
    expect(token(error, description)).toEqual([kind, message, error]);
  });

  test("that is not known, or no answer of Google's", () => {
    expect(token("server_error", undefined, 503)).toEqual([
      "connection",
      "Google's sign-in is not available. Try again in some minutes.",
      undefined,
    ]);
    expect(token("made_up")).toEqual([...NOT_GOOGLE, undefined]);
    expect(token("constructor")).toEqual([...NOT_GOOGLE, undefined]);
    expect(token({ code: 5 })).toEqual([...NOT_GOOGLE, undefined]);
    expect(tokenRefusalOf({ status: 404, body: undefined }).message).toBe(notGoogle().message);
  });
});

test("nothing Google wrote is repeated, but for one word in capitals", () => {
  const secrets = `'Orders'!A1:B2 of ${SPREADSHEET_ID}, ${CLIENT_EMAIL}, ${KEY_ID}, project 4711`;
  for (const status of [400, 401, 403, 404, 429, 500, 418]) {
    const error = {
      code: status,
      message: secrets,
      status: secrets,
      details: [{ reason: secrets, metadata: { quota_limit: secrets, quota_limit_value: secrets, consumer: secrets } }],
    };
    for (const operation of ["about", "block"] as const) {
      const { message, facts } = read({ status, body: { error } }, operation);
      expect(JSON.stringify([message, facts])).not.toMatch(
        /Orders|4711|made_Spreadsheet|gserviceaccount|0123456789abcdef/,
      );
    }
  }
  const { message, facts } = tokenRefusalOf({ status: 400, body: { error: secrets, error_description: secrets } });
  expect(JSON.stringify([message, facts])).not.toMatch(/Orders|4711|gserviceaccount/);
  expect(read(googleError(429, "RESOURCE_EXHAUSTED", { reason: "RATE_LIMIT_EXCEEDED" })).facts.code).toBe(
    "RATE_LIMIT_EXCEEDED",
  );
});
