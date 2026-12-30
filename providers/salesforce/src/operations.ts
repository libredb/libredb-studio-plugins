/**
 * Every request the package can send, as a closed table. None of it changes anything in an org: each is a GET, but for
 * the one that asks for a token, and a composite, whose body is written here alone and is a list of GETs of the
 * descriptions of objects. What stands in an address is the package's own text, a checked name, a checked place of a
 * result, or a statement the gate read (gate.ts).
 */
import { refusedBeforeSend, SalesforceError } from "./errors";

/** The one version of the API the package speaks: another could read a statement differently. */
export const API_VERSION = "67.0";
const API = `/services/data/v${API_VERSION}`;

/** The most descriptions one composite asks for. */
export const COMPOSITE_PARTS = 25;

/** What a request asks for. */
export type ApiRequest =
  /** The versions the address serves. It takes no token and counts as no call. */
  | { readonly operation: "versions" }
  | { readonly operation: "root" }
  /** Every object, unless none changed since `since`, a date as HTTP writes one. */
  | { readonly operation: "objects"; readonly since?: string }
  | { readonly operation: "describe"; readonly name: string }
  | { readonly operation: "describeMany"; readonly names: readonly string[] }
  | { readonly operation: "query"; readonly statement: string; readonly batchSize: number }
  | { readonly operation: "more"; readonly locator: string; readonly batchSize: number };

export type OperationName = ApiRequest["operation"];

/** A request as it is sent, but for its token. */
export interface SentRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  /** What stands behind the question mark, encoded. */
  readonly query?: string;
  readonly body?: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** What asks for a token. Its credential is the one header the client adds. */
export const TOKEN_REQUEST = Object.freeze({
  method: "POST",
  path: "/services/oauth2/token",
  form: Object.freeze({ grant_type: "client_credentials" }),
} as const);

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,254}$/;
/** The place of the next records in the address Salesforce names them by: an id, and the number of the next record. */
const NEXT_RECORDS = new RegExp(`^${API.replace(".", "\\.")}/query/([A-Za-z0-9]{15,60}-[0-9]{1,9})$`);
const LOCATOR = /^[A-Za-z0-9]{15,60}-[0-9]{1,9}$/;

/** Address and headers may take 16,384 bytes together, and a token is a part of them. */
const MAX_ADDRESS = 12_000;
export const ADDRESS_TOO_LONG =
  "This statement is too long for one request. Shorten a list in WHERE, or select its values with a query of their own.";
const NO_NAME = "This is no name of a Salesforce object. Nothing was sent.";
const UNKNOWN_NEXT = "Salesforce named the next rows in a form this package does not know.";

function described(name: string): string {
  if (!NAME.test(name)) throw refusedBeforeSend(NO_NAME);
  return `${API}/sobjects/${name}/describe/`;
}

/** The place of the next records out of the address an answer names, of which nothing else is used. */
export function locatorOf(nextRecordsUrl: unknown): string {
  const locator = typeof nextRecordsUrl === "string" ? NEXT_RECORDS.exec(nextRecordsUrl)?.[1] : undefined;
  if (locator === undefined) throw new SalesforceError("query", UNKNOWN_NEXT);
  return locator;
}

const batches = (size: number) => ({ "sforce-query-options": `batchSize=${size}` });

/** The request that asks for what `request` names. */
export function requestOf(request: ApiRequest): SentRequest {
  switch (request.operation) {
    case "versions":
      return { method: "GET", path: "/services/data/", headers: {} };
    case "root":
      return { method: "GET", path: `${API}/`, headers: {} };
    case "objects": {
      const { since } = request;
      return {
        method: "GET",
        path: `${API}/sobjects/`,
        headers: since === undefined ? {} : { "if-modified-since": since },
      };
    }
    case "describe":
      return { method: "GET", path: described(request.name), headers: {} };
    case "describeMany": {
      const parts = request.names.map((name, at) => ({ method: "GET", url: described(name), referenceId: `r${at}` }));
      return {
        method: "POST",
        path: `${API}/composite`,
        body: JSON.stringify({ allOrNone: false, compositeRequest: parts }),
        headers: {},
      };
    }
    case "query": {
      const sent = { path: `${API}/query/`, query: `q=${encodeURIComponent(request.statement)}` };
      if (sent.path.length + 1 + sent.query.length > MAX_ADDRESS) throw refusedBeforeSend(ADDRESS_TOO_LONG);
      return { method: "GET", ...sent, headers: batches(request.batchSize) };
    }
    case "more":
      if (!LOCATOR.test(request.locator)) throw new SalesforceError("query", UNKNOWN_NEXT);
      return { method: "GET", path: `${API}/query/${request.locator}`, headers: batches(request.batchSize) };
  }
}
