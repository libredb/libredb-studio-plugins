/**
 * A window of rows, an offset and a limit, read as the server's numbered pages, one after another. The page size is the
 * one that holds the whole window in the fewest pages, and of those the smallest, since an answer is bounded in bytes and
 * a large page of large records would pass that bound. So a window of up to 1,000 rows takes one page or two. The size is
 * chosen before the length of the list is known: where the list ends inside the window, a larger page could have saved a
 * request.
 *
 * The server states the total in a header of every page, so the end is known without asking past it. A row can be
 * missed or repeated when one is added or removed between two pages, which the server gives no way to prevent; a total
 * that differs between two pages shows it, and as many added as removed stay unseen.
 */
import { notTheThingsStack } from "./refusals";
import { type RouteId, type RouteIds, SERVER_PAGE_LIMIT } from "./routes";
import type { Surface } from "./surface";

export type ServerRecord = Readonly<Record<string, unknown>>;

export interface ServerList {
  readonly route: RouteId;
  readonly ids: RouteIds;
  /** The member of the answer that holds the records. */
  readonly member: string;
  readonly order: string;
  /** Whether only what the tree shows of a record is asked for. */
  readonly tree?: boolean;
}

export interface ServerWindow {
  readonly records: readonly ServerRecord[];
  /** How many records there are in all, or null where the server did not say. */
  readonly total: number | null;
  /** Whether two pages stated different totals, so the list changed while it was read. */
  readonly changed: boolean;
}

/**
 * The records of one page. An empty page has no member at all; anything else that is no list, and a list longer than
 * the page asked for, is refused.
 */
function recordsOf(body: ServerRecord, member: string, size: number): readonly ServerRecord[] {
  const records = body[member] ?? [];
  if (
    !Array.isArray(records) ||
    records.length > size ||
    !records.every((each) => typeof each === "object" && each !== null)
  ) {
    throw notTheThingsStack();
  }
  return records;
}

/** The page size that holds the window in the fewest pages, the smallest where several do. */
function pageSize(offset: number, limit: number): number {
  let best = { size: SERVER_PAGE_LIMIT, pages: Number.POSITIVE_INFINITY };
  for (let size = 1; size <= SERVER_PAGE_LIMIT; size += 1) {
    const pages = Math.floor((offset + limit - 1) / size) - Math.floor(offset / size) + 1;
    if (pages < best.pages) best = { size, pages };
  }
  return best.size;
}

export async function readWindow(
  surface: Surface,
  { route, ids, member, order, tree }: ServerList,
  offset: number,
  limit: number,
): Promise<ServerWindow> {
  const size = pageSize(offset, limit);
  const first = Math.floor(offset / size);
  const end = offset + limit;
  const records: ServerRecord[] = [];
  let total: number | null = null;
  let changed = false;
  for (let page = first; page * size < end; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the next page is asked for only when this one did not end the list.
    const answer = await surface.client.read(route, ids, surface.bounds(), {
      limit: size,
      page: page + 1,
      order,
      tree,
    });
    const found = recordsOf(answer.body, member, size);
    records.push(...found);
    // An application's and a gateway's key are answered an empty object without a total.
    const stated = answer.total ?? (page === 0 && found.length === 0 ? 0 : null);
    changed ||= total !== null && stated !== null && stated !== total;
    total = stated;
    if (found.length < size || (total !== null && (page + 1) * size >= total)) break;
  }
  // The server counts a page's first row in 32 bits, so a very large offset comes round to rows of the start.
  if (total !== null && offset >= total) return { records: [], total, changed };
  const from = offset - first * size;
  return { records: records.slice(from, from + limit), total, changed };
}
