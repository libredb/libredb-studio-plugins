/**
 * Every request the package can send, as a closed table: the sign-in, and four ways to call one method of the Google
 * Sheets API that reads (`spreadsheets.get`). No other module names a host, a path, a method or a member of an answer.
 *
 * Nothing here writes: all but the sign-in are a GET, and the token has the read-only scope alone, with which Google
 * refuses a write. Each request names the members it wants, so an answer holds nothing the package does not read: not
 * the spreadsheet's title, not a comment, not the message of an error, which can repeat the content of the sheet.
 */

export const TOKEN_HOST = "oauth2.googleapis.com";
export const API_HOST = "sheets.googleapis.com";
/** The one address the key's signature is sent to. */
export const TOKEN_URL = `https://${TOKEN_HOST}/token`;
export const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";

/** How the cells of a result are shown. */
export type Show = "values" | "formulas" | "text";

export type ReadRequest =
  /** Whether the spreadsheet can still be read. */
  | { readonly operation: "alive"; readonly spreadsheetId: string }
  /** Its sheets, tables and named ranges. */
  | { readonly operation: "about"; readonly spreadsheetId: string }
  /** The first rows of many sheets and tables. */
  | { readonly operation: "heads"; readonly spreadsheetId: string; readonly ranges: readonly string[] }
  /** The header row and a rectangle of one sheet. */
  | {
      readonly operation: "block";
      readonly spreadsheetId: string;
      readonly ranges: readonly string[];
      readonly show: Show;
      /** Whether the merged areas of the sheet are asked for as well. */
      readonly merges: boolean;
      /** The list that says where the source stands now, for one that can move while its grid stays as it is. */
      readonly place?: "table" | "range";
    };
export type GoogleRequest = ReadRequest | { readonly operation: "token"; readonly assertion: string };

export interface HttpRequest {
  readonly method: "GET" | "POST";
  readonly host: typeof TOKEN_HOST | typeof API_HOST;
  readonly path: string;
  readonly query: readonly (readonly [string, string])[];
  readonly form?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

const MIB = 1_048_576;
const RANGE = "range";
const GRID = "gridProperties(rowCount,columnCount)";

const NAMED_RANGES = `namedRanges(namedRangeId,name,${RANGE})`;
const TABLES = `tables(tableId,name,${RANGE},rowsProperties(footerColorStyle))`;

const ABOUT = [
  "spreadsheetId",
  "properties(locale,timeZone)",
  NAMED_RANGES,
  `sheets(properties(sheetId,title,index,sheetType,hidden,${GRID}),${TABLES})`,
].join(",");

const CELL = [
  "effectiveValue(numberValue,stringValue,boolValue,errorValue(type))",
  "effectiveFormat(numberFormat)",
].join(",");
const MORE_OF_A_CELL: Readonly<Record<Show, string>> = Object.freeze({
  values: "",
  formulas: ",userEnteredValue(formulaValue)",
  text: ",formattedValue",
});

const cells = (show: Show, merges = false, place?: "table" | "range"): string =>
  `spreadsheetId${place === "range" ? `,${NAMED_RANGES}` : ""},sheets(properties(sheetId,title,${GRID}),data(startRow,startColumn,rowData(values(${CELL}${MORE_OF_A_CELL[show]})))${merges ? ",merges" : ""}${place === "table" ? `,${TABLES}` : ""})`;

const read = (
  spreadsheetId: string,
  fields: string,
  ranges: readonly string[],
  bounds: Pick<HttpRequest, "timeoutMs" | "maxBytes">,
): HttpRequest => ({
  method: "GET",
  host: API_HOST,
  path: `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`,
  query: [...ranges.map((range) => ["ranges", range] as const), ["fields", fields], ["prettyPrint", "false"]],
  ...bounds,
});

/** The one way a request of the package is made. */
export function requestOf(request: GoogleRequest): HttpRequest {
  switch (request.operation) {
    case "token":
      return {
        method: "POST",
        host: TOKEN_HOST,
        path: "/token",
        query: [],
        form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: request.assertion },
        timeoutMs: 30_000,
        maxBytes: 65_536,
      };
    case "alive":
      return read(request.spreadsheetId, "spreadsheetId", [], { timeoutMs: 30_000, maxBytes: 65_536 });
    case "about":
      return read(request.spreadsheetId, ABOUT, [], { timeoutMs: 30_000, maxBytes: 16 * MIB });
    case "heads":
      return read(request.spreadsheetId, cells("values"), request.ranges, {
        timeoutMs: 120_000,
        maxBytes: 32 * MIB,
      });
    case "block":
      return read(request.spreadsheetId, cells(request.show, request.merges, request.place), request.ranges, {
        timeoutMs: 120_000,
        maxBytes: 32 * MIB,
      });
  }
}
