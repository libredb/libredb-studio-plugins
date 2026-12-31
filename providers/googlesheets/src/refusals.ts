/**
 * What Google refused, as a sentence of the package's own. Google's words are never shown: they name the project's
 * number, sheets and ranges, and an address may hold more. Of an answer the package reads the status, one word for it,
 * one for its reason and the name and the number of a quota, each held to a form.
 */
import { SheetsError, type SheetsErrorKind } from "./errors";
import type { ReadRequest } from "./operations";

const WORD = /^[A-Z_]{1,60}$/;
const TOKEN_WORD = /^[a-z_]{1,60}$/;
const QUOTA_NAME = /^[\w.:-]{1,120}$/;
const QUOTA_NUMBER = /^\d{1,7}$/;
const MAX_DETAILS = 20;
const MAX_WAIT_S = 3_600;
const USUAL_READS = "60";

const NOT_GOOGLE = "The address did not answer as the Google Sheets API does.";
const NOT_AVAILABLE =
  "Google Sheets did not answer in time or is not available. A sheet with many formulas can cause it: read fewer columns or rows.";
const SIGN_IN_NOT_AVAILABLE = "Google's sign-in is not available. Try again in some minutes.";
const NOT_SHARED =
  "The spreadsheet is not shared with this service account. Open it in Google Sheets, choose Share, and add the client_email of the key file as Viewer.";
const NOT_ENABLED =
  "The Google Sheets API is not enabled in the project of this service account. Enable it in the Google Cloud console and wait some minutes.";
const NOT_KNOWN =
  "Google refused this for a reason that LibreDB Studio does not know. Check that the spreadsheet is shared with the client_email of the key file, then look at the project in the Google Cloud console.";
/** Why Google refuses with 403, by its reason; one that states none is a spreadsheet that is not shared. */
const FORBIDDEN: ReadonlyMap<string, string> = new Map([
  ["SERVICE_DISABLED", NOT_ENABLED],
  [
    "CONSUMER_SUSPENDED",
    "Google has suspended the project of this service account. Look at the project in the Google Cloud console.",
  ],
  [
    "BILLING_DISABLED",
    "Billing is off in the project of this service account. Turn it on in the Google Cloud console.",
  ],
  ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "Google says that the token of this key lacks the scope to read spreadsheets."],
]);
const UNKNOWN_ID =
  "Google knows no spreadsheet with this id. Copy the address again. A document of another kind cannot be read.";
const NOT_A_SPREADSHEET =
  "This file is not a Google spreadsheet, perhaps an Excel file kept in Drive. Open it and choose File, Save as Google Sheets.";
const NOT_READABLE = "This file cannot be read as a spreadsheet.";
const REFUSED_REQUEST = "Google refused the request (400).";
const TOKEN_REFUSED = "Google refused the token right after a new sign-in.";
const KEY_REFUSED = "Google refused the key. It may have been deleted, or its service account.";
const CLOCK = "Google refused the sign-in because of its time. Check the clock of the Studio server.";
const DISABLED = "Google does not accept this service account. It may be disabled.";
const ORGANISATION = "A rule of the organisation does not allow this sign-in.";

type Json = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const formed = (value: unknown, form: RegExp): string | undefined =>
  typeof value === "string" && form.test(value) ? value : undefined;

/** The failure for an answer that has not the form Google's documents give it. */
export const notGoogle = (): SheetsError => new SheetsError("connection", NOT_GOOGLE);

interface Said {
  readonly status: string | undefined;
  readonly reason: string | undefined;
  readonly quota: string | undefined;
  readonly quotaNumber: string | undefined;
}

/** What is read of an error's body. */
function saidOf(body: unknown): Said {
  const error = isObject(body) && isObject(body.error) ? body.error : {};
  const details = Array.isArray(error.details) ? error.details.slice(0, MAX_DETAILS) : [];
  const info = details.find((each): each is Json => isObject(each) && formed(each.reason, WORD) !== undefined);
  const metadata = isObject(info?.metadata) ? info.metadata : {};
  return {
    status: formed(error.status, WORD),
    reason: formed(info?.reason, WORD),
    quota: formed(metadata.quota_limit, QUOTA_NAME),
    quotaNumber: formed(metadata.quota_limit_value, QUOTA_NUMBER),
  };
}

function waitOf(retryAfter: string | null): string {
  const seconds = retryAfter !== null && /^\d{1,4}$/.test(retryAfter) ? Number(retryAfter) : 0;
  if (seconds < 1 || seconds > MAX_WAIT_S) return "Wait a minute";
  return `Wait ${seconds} second${seconds === 1 ? "" : "s"}`;
}

function quotaSentence({ quota, quotaNumber }: Said, retryAfter: string | null): string {
  const again = `${waitOf(retryAfter)} and run the request again.`;
  if (quota === undefined || !/PerUser/i.test(quota)) {
    return `Google's reads for this project are used up for this minute. ${again}`;
  }
  return `Google's reads for this service account are used up for this minute: ${quotaNumber ?? USUAL_READS}, shared by every connection that uses its key. Nothing is broken. ${again}`;
}

export interface Refused {
  readonly status: number;
  /** The body as JSON, or undefined where it is none. */
  readonly body: unknown;
  readonly retryAfter: string | null;
}

/** The failure for an answer of the Sheets API whose status is not 200. */
export function refusalOf(operation: ReadRequest["operation"], { status, body, retryAfter }: Refused): SheetsError {
  const said = saidOf(body);
  const code = said.reason ?? said.status;
  const failed = (kind: SheetsErrorKind, sentence: string, more: { stale?: boolean; tokenRefused?: boolean } = {}) =>
    new SheetsError(kind, sentence, { ...(code === undefined ? {} : { code }), ...more });
  if (status === 401) return failed("authentication", TOKEN_REFUSED, { tokenRefused: true });
  if (status === 429) return failed("query", quotaSentence(said, retryAfter));
  if (status === 500 || (status >= 502 && status <= 504)) return failed("connection", NOT_AVAILABLE);
  // Google's refusals name themselves; a proxy's page has the same numbers and no such name.
  if (said.status === undefined) return notGoogle();
  if (status === 403) {
    const { reason } = said;
    return failed("permission", reason === undefined ? NOT_SHARED : (FORBIDDEN.get(reason) ?? NOT_KNOWN));
  }
  if (status === 404) return failed("connection", UNKNOWN_ID);
  if (status !== 400) return notGoogle();
  if (said.status === "FAILED_PRECONDITION") return failed("connection", NOT_A_SPREADSHEET);
  if (operation === "about" || operation === "alive") return failed("connection", NOT_READABLE);
  return failed("query", REFUSED_REQUEST, { stale: true });
}

const SIGN_IN_REFUSALS: Readonly<Record<string, readonly [SheetsErrorKind, string]>> = Object.freeze({
  invalid_grant: ["authentication", KEY_REFUSED],
  disabled_client: ["authentication", DISABLED],
  invalid_client: ["authentication", DISABLED],
  unauthorized_client: ["authentication", DISABLED],
  access_denied: ["permission", ORGANISATION],
  admin_policy_enforced: ["permission", ORGANISATION],
  org_internal: ["permission", ORGANISATION],
} as const);

/** The failure for an answer of the sign-in whose status is not 200. */
export function tokenRefusalOf({ status, body }: Pick<Refused, "status" | "body">): SheetsError {
  const { error, error_description: description } = isObject(body) ? body : ({} as Json);
  const word = formed(error, TOKEN_WORD);
  const known = word !== undefined && Object.hasOwn(SIGN_IN_REFUSALS, word) ? SIGN_IN_REFUSALS[word] : undefined;
  if (known === undefined || word === undefined) {
    return status === 429 || status >= 500 ? new SheetsError("connection", SIGN_IN_NOT_AVAILABLE) : notGoogle();
  }
  const ofTime = word === "invalid_grant" && typeof description === "string" && /\b(?:iat|exp)\b/i.test(description);
  return new SheetsError(known[0], ofTime ? CLOCK : known[1], { code: word });
}
