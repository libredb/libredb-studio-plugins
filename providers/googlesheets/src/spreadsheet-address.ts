/**
 * The spreadsheet a connection names: the address from the browser, or the id in it. Only the id is kept, the address
 * is never called, and the sheet it points at (`gid`) is not read, since the tree shows every sheet.
 */
import { configError } from "./errors";

/** The one form taken; the manifest states the same, so the dialog refuses with the same rule. */
export const ADDRESS =
  /^(?:https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d{1,2}\/)?d\/(?!e\/))?([A-Za-z0-9_-]{20,128})(?:\/[^\s]{0,1000}|[?#][^\s]{0,1000})?$/;

export const ADDRESS_SENTENCE =
  "Enter the address of a Google spreadsheet, or its id. An address of a published page, with /d/e/ in it, cannot be read. Nothing was sent.";

export function readSpreadsheetId(text: string): string {
  const id = ADDRESS.exec(text.trim())?.[1];
  if (id === undefined) throw configError(ADDRESS_SENTENCE);
  return id;
}
