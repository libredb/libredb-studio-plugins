/**
 * A server scripted from Google's documentation: the sign-in of a service account, and `spreadsheets.get` with its
 * ranges and its field mask. It says nothing about Google itself, which it was never compared with.
 *
 * It answers exactly the members a mask names, leaves out what is empty behind the last filled cell and row, and
 * refuses what Google's page refuses. A method, a parameter, a mask or an assertion it does not know is a fault, which
 * fails the test at its end: the package would be sending something nobody read about.
 */
import { verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import members from "../fixtures/documented/members.json" with { type: "json" };
import { CLIENT_EMAIL, KEY_ID, keyPair, SPREADSHEET_ID } from "./credentials";

export type Json = Record<string, unknown>;
/** A cell as the API describes it, every member it may be asked for. */
export type Cell = Json;

export interface FakeSheet {
  id: number;
  title: string;
  rows: number;
  columns: number;
  hidden?: boolean;
  type?: string;
  /** The filled cells, by row and column. */
  cells?: (readonly (Cell | null)[])[];
  /** Makes a cell in the place of `cells`, for a sheet too large to be held. */
  make?: (row: number, column: number) => Cell | null;
  merges?: Json[];
  tables?: Json[];
}

export interface FakeSpreadsheet {
  id: string;
  locale: string;
  timeZone: string;
  sheets: FakeSheet[];
  namedRanges: Json[];
}

export interface Read {
  readonly path: string;
  readonly ranges: readonly string[];
  readonly fields: string;
  readonly authorization: string;
  readonly url: string;
}

/** What a test puts in the place of an answer: another one, none at all, or none before the test ends. */
export type Instead =
  { readonly status: number; readonly body: unknown; readonly headers?: Record<string, string> } | "lose" | "hang";

export interface FakeGoogle {
  readonly port: number;
  readonly spreadsheet: FakeSpreadsheet;
  /** Every read that arrived, in order. */
  readonly reads: Read[];
  /** Every assertion the sign-in got. */
  readonly assertions: string[];
  /** Decides before the server does; undefined lets it answer. */
  instead: ((read: Read, count: number) => Instead | undefined | Promise<Instead | undefined>) | undefined;
  insteadOfToken: (() => Instead | undefined) | undefined;
  /** Whether the file is shared with the account. */
  shared: boolean;
  /** The reads a minute it answers. */
  quota: number;
  /** Takes back every token it gave. */
  revoke(): void;
  /** Ends it, and fails where it was sent anything it does not know. */
  close(): Promise<void>;
}

/** An error in the form Google's design guide gives it. */
export const googleError = (code: number, status: string, info?: { reason: string; metadata?: Json }): Instead => ({
  status: code,
  body: {
    error: {
      code,
      message: `Made words that name 'Orders'!A1, ${CLIENT_EMAIL} and project 4711.`,
      status,
      ...(info === undefined
        ? {}
        : { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "googleapis.com", ...info }] }),
    },
  },
});

export const quotaError = (value = "60"): Instead =>
  googleError(429, "RESOURCE_EXHAUSTED", {
    reason: "RATE_LIMIT_EXCEEDED",
    metadata: {
      consumer: "projects/4711",
      service: "sheets.googleapis.com",
      quota_limit: "ReadRequestsPerMinutePerUser",
      quota_limit_value: value,
    },
  });

type Mask = Map<string, Mask | null>;

/** Reads `a,b(c,d)`, each member one the discovery document declares at its place. */
export function readMask(text: string): Mask {
  const schemas = members.schemas as unknown as Record<string, Record<string, string>>;
  let at = 0;
  const list = (schema: string): Mask => {
    const mask: Mask = new Map();
    for (;;) {
      const name = /^[A-Za-z]+/.exec(text.slice(at))?.[0] ?? "";
      const type = schemas[schema]?.[name];
      if (type === undefined) throw new Error(`the mask names "${name}", which ${schema} does not have`);
      if (mask.has(name)) throw new Error(`the mask names "${name}" twice`);
      at += name.length;
      if (text[at] === "(") {
        at += 1;
        mask.set(name, list(type));
        if (text[at] !== ")") throw new Error("the mask closes no bracket");
        at += 1;
      } else mask.set(name, null);
      if (text[at] !== ",") return mask;
      at += 1;
    }
  };
  const mask = list(members.root);
  if (at !== text.length) throw new Error("the mask goes on behind its end");
  return mask;
}

function masked(value: unknown, mask: Mask | null): unknown {
  if (mask === null) return value;
  if (Array.isArray(value)) return value.map((each) => masked(each, mask));
  const picked: Json = {};
  for (const [name, inner] of mask) {
    const member = (value as Json)[name];
    if (member !== undefined) picked[name] = masked(member, inner);
  }
  return picked;
}

const numberOf = (letters: string): number =>
  [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);

interface Asked {
  readonly sheet: FakeSheet;
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

/** The rectangle of a range in A1 form, from 0 and without its end; undefined where Google refuses it. */
function askedOf(range: string, { sheets }: FakeSpreadsheet): Asked | undefined {
  const [, quoted, left, top, right, bottom] =
    /^'((?:[^']|'')+)'!([A-Z]+)([1-9]\d*):([A-Z]+)([1-9]\d*)$/.exec(range) ?? [];
  if (quoted === undefined) throw new Error(`"${range}" is not of the form the package sends`);
  const title = quoted.replaceAll("''", "'");
  const sheet = sheets.find((each) => each.title === title && (each.type ?? "GRID") === "GRID");
  if (sheet === undefined) return undefined;
  const asked = {
    sheet,
    top: Number(top) - 1,
    left: numberOf(left as string) - 1,
    bottom: Number(bottom),
    right: numberOf(right as string),
  };
  if (asked.bottom <= asked.top || asked.right <= asked.left) throw new Error(`"${range}" holds no cell`);
  return asked.bottom > sheet.rows || asked.right > sheet.columns ? undefined : asked;
}

function dataOf({ sheet, top, left, bottom, right }: Asked, mask: Mask | null): Json {
  const cellAt = sheet.make ?? ((row: number, column: number) => sheet.cells?.[row]?.[column] ?? null);
  const rowData: Json[] = [];
  for (let row = top; row < bottom; row += 1) {
    const values: unknown[] = [];
    for (let column = left; column < right; column += 1) values.push(masked(cellAt(row, column) ?? {}, mask));
    while (values.length > 0 && Object.keys(values.at(-1) as object).length === 0) values.pop();
    rowData.push(values.length === 0 ? {} : { values });
  }
  while (rowData.length > 0 && rowData.at(-1)?.values === undefined) rowData.pop();
  return {
    ...(top === 0 ? {} : { startRow: top }),
    ...(left === 0 ? {} : { startColumn: left }),
    ...(rowData.length === 0 ? {} : { rowData }),
  };
}

/** The answer to a read, or undefined where Google refuses one of its ranges. */
function answerOf(spreadsheet: FakeSpreadsheet, ranges: readonly string[], mask: Mask): unknown {
  const asked = ranges.map((range) => askedOf(range, spreadsheet));
  if (asked.includes(undefined)) return undefined;
  const cellMask = [...["sheets", "data", "rowData", "values"]].reduce<Mask | null | undefined>(
    (at, name) => at?.get(name),
    mask,
  );
  const wanted = ranges.length === 0 ? spreadsheet.sheets : [...new Set(asked.map((each) => each!.sheet))];
  const sheets = wanted.map((sheet) => ({
    properties: {
      ...(sheet.id === 0 ? {} : { sheetId: sheet.id }),
      title: sheet.title,
      index: spreadsheet.sheets.indexOf(sheet),
      sheetType: sheet.type ?? "GRID",
      ...(sheet.hidden === true ? { hidden: true } : {}),
      ...((sheet.type ?? "GRID") === "GRID"
        ? { gridProperties: { rowCount: sheet.rows, columnCount: sheet.columns } }
        : {}),
    },
    ...(ranges.length === 0
      ? {}
      : { data: asked.filter((each) => each!.sheet === sheet).map((each) => dataOf(each!, cellMask ?? null)) }),
    ...(sheet.merges === undefined ? {} : { merges: sheet.merges }),
    ...(sheet.tables === undefined ? {} : { tables: sheet.tables }),
  }));
  const { id, locale, timeZone, namedRanges } = spreadsheet;
  return masked(
    { spreadsheetId: id, properties: { locale, timeZone, title: "Not asked for" }, namedRanges, sheets },
    mask,
  );
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Checks the assertion as the page of the sign-in describes it. */
function checkAssertion(assertion: string): void {
  const [header, claims, signature] = assertion.split(".") as [string, string, string];
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Json;
  const signed = Buffer.from(`${header}.${claims}`);
  if (!verify("sha256", signed, keyPair().publicKey, Buffer.from(signature, "base64url"))) throw new Error("signature");
  if (JSON.stringify(read(header)) !== JSON.stringify({ alg: "RS256", typ: "JWT", kid: KEY_ID })) {
    throw new Error("header");
  }
  const { iss, scope, aud, iat, exp, ...others } = read(claims);
  const isRight =
    iss === CLIENT_EMAIL &&
    scope === "https://www.googleapis.com/auth/spreadsheets.readonly" &&
    aud === "https://oauth2.googleapis.com/token" &&
    Math.abs((iat as number) - Date.now() / 1_000) < 60 &&
    exp === (iat as number) + 3_600;
  if (!isRight || Object.keys(others).length > 0) throw new Error("claims");
}

export const spreadsheetOf = (...sheets: FakeSheet[]): FakeSpreadsheet => ({
  id: SPREADSHEET_ID,
  locale: "en_US",
  timeZone: "Europe/Istanbul",
  sheets,
  namedRanges: [],
});

export async function fakeGoogle(
  spreadsheet: FakeSpreadsheet,
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeGoogle> {
  const faults: string[] = [];
  const reads: Read[] = [];
  const arrived: number[] = [];
  const assertions: string[] = [];
  const valid = new Set<string>();

  const give = (response: ServerResponse, instead: Instead): void => {
    if (instead === "hang") return;
    if (instead === "lose") return void response.destroy();
    const { status, body, headers } = instead;
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const type = typeof body === "string" ? "text/html" : "application/json; charset=UTF-8";
    response.writeHead(status, { "content-type": type, ...headers }).end(text);
  };

  const token = async (request: IncomingMessage): Promise<Instead> => {
    const form = new URLSearchParams(await bodyOf(request));
    const assertion = form.get("assertion") ?? "";
    assertions.push(assertion);
    const names = [...form.keys()].sort().join();
    if (request.method !== "POST" || names !== "assertion,grant_type") throw new Error(`the sign-in got ${names}`);
    if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") throw new Error("the grant");
    checkAssertion(assertion);
    const instead = google.insteadOfToken?.();
    if (instead !== undefined) return instead;
    const access = `ya29.made-token-${assertions.length}`;
    valid.add(access);
    return { status: 200, body: { access_token: access, expires_in: 3_599, token_type: "Bearer" } };
  };

  const read = async (request: IncomingMessage, url: URL): Promise<Instead> => {
    if (request.method !== "GET") throw new Error(`${request.method} on ${url.pathname}`);
    const unknown = [...url.searchParams.keys()].filter((name) => !["ranges", "fields", "prettyPrint"].includes(name));
    if (unknown.length > 0) throw new Error(`the parameter ${unknown.join()}`);
    if (url.searchParams.get("prettyPrint") !== "false") throw new Error("prettyPrint");
    const { accept, authorization = "", "user-agent": agent } = request.headers;
    if (accept !== "application/json" || agent !== "LibreDB-Studio") throw new Error("the headers");
    const ranges = url.searchParams.getAll("ranges");
    const fields = url.searchParams.get("fields") ?? "";
    const mask = readMask(fields);
    const now = Date.now();
    const sameMinute = arrived.filter((at) => now - at < 60_000).length;
    arrived.push(now);
    const one = { path: url.pathname, ranges, fields, authorization, url: request.url as string };
    reads.push(one);
    const instead = await google.instead?.(one, reads.length);
    if (instead !== undefined) return instead;
    if (sameMinute >= google.quota) return quotaError(String(google.quota));
    if (!valid.has(authorization.replace("Bearer ", ""))) return googleError(401, "UNAUTHENTICATED");
    if (url.pathname !== `/v4/spreadsheets/${spreadsheet.id}`) return googleError(404, "NOT_FOUND");
    if (!google.shared) return googleError(403, "PERMISSION_DENIED");
    const body = answerOf(spreadsheet, ranges, mask);
    return body === undefined ? googleError(400, "INVALID_ARGUMENT") : { status: 200, body };
  };

  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url as string, "http://made.invalid");
    const answered = url.pathname === "/token" ? token(request) : read(request, url);
    answered.then(
      (instead) => give(response, instead),
      (error: unknown) => {
        faults.push(String(error));
        give(response, { status: 500, body: "" });
      },
    );
  };
  const server = tls === undefined ? createServer(answer) : createTlsServer(tls, answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const google: FakeGoogle = {
    port: (server.address() as AddressInfo).port,
    spreadsheet,
    reads,
    assertions,
    instead: undefined,
    insteadOfToken: undefined,
    shared: true,
    quota: Number.POSITIVE_INFINITY,
    revoke: () => valid.clear(),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      if (faults.length > 0)
        throw new Error(`the scripted server was sent what it does not know: ${faults.join("; ")}`);
    },
  };
  return google;
}
