/**
 * A list of the catalog, followed page by page. A catalog may answer fewer names than were asked for, none on a page
 * that is not the last, or one page again, so the pages are bounded and not only the names.
 */
import type { NamesPage } from "./answers";
import type { Send } from "./client";
import { IcebergError, notIceberg } from "./errors";
import { compareNames, spelled } from "./names";
import { encoded, type IcebergRequest } from "./requests";

/** The most names one request asks for. */
export const PAGE_SIZE = 1_000;
/** The most names of one list. */
export const MAX_NAMES = 10_000;
/** The most pages in a row without a new name. */
const MAX_EMPTY_PAGES = 100;
/** The longest token of a page, as it is sent. */
const MAX_TOKEN = 8_192;

const AGAIN = "The catalog answered one page twice, or 100 pages without a name, so its list was given up.";

export interface Listed {
  /** Each name once, in the order of their bytes. */
  readonly names: readonly (readonly string[])[];
  /** Whether the list ended by itself, and not at the most names of one. */
  readonly whole: boolean;
}

export async function listed(
  send: Send,
  requestOf: (page: { readonly pageToken: string; readonly pageSize: number }) => IcebergRequest,
  pageIn: (body: unknown) => NamesPage,
): Promise<Listed> {
  const names = new Map<string, readonly string[]>();
  const tokens = new Set<string>();
  const answer = (whole: boolean): Listed => ({
    names: [...names].sort(([left], [right]) => compareNames(left, right)).map(([, name]) => name),
    whole,
  });
  let pageToken = "";
  for (let empty = 0; empty < MAX_EMPTY_PAGES;) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the token the one before it answered.
    const { body } = await send(requestOf({ pageToken, pageSize: PAGE_SIZE }));
    const page = pageIn(body);
    const before = names.size;
    for (const name of page.names) {
      names.set(spelled(name), name);
      if (names.size > MAX_NAMES) {
        names.delete(spelled(name));
        return answer(false);
      }
    }
    if (page.next === undefined) return answer(true);
    if (!page.next.isWellFormed() || encoded(page.next).length > MAX_TOKEN) throw notIceberg();
    if (tokens.has(page.next)) break;
    tokens.add(page.next);
    pageToken = page.next;
    empty = names.size === before ? empty + 1 : 0;
  }
  throw new IcebergError("database", AGAIN);
}
