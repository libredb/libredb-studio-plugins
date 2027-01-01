/**
 * How a read goes on from one window of the hits to the next. The server numbers the hits as they match at the moment,
 * so a document that is added, deleted or changed in between moves every one behind it, and the next number would leave
 * rows out or give them again.
 *
 * So a window begins at the last row that was read, and that row has to stand there still, with the same content: then
 * nothing before it moved, and the read goes on behind it. Where another stands there, the rows read last are looked for
 * around that place. The order of the hits is a matter of each document alone, so a document nobody touched stays behind
 * the ones it stood behind, and every such document that stands before a row nobody touched either was read.
 *
 * A row that is found at another place may have been moved by itself, and the ones it passed were not read. So the read
 * goes on behind the last known row before the first unknown one, and leaves out the known ones behind that.
 *
 * A curated row stands at its place whatever moves, so it says nothing of the others.
 */
import { createHash } from "node:crypto";
import type { JsonObject } from "./answer";
import { TypesenseError } from "./errors";
import type { Hit, Window } from "./search";

/** What one window answered. */
export interface Answered {
  readonly hits: readonly Hit[];
  readonly found: number;
  readonly cut: boolean;
}

/** Asks for the windows in one request. `alone` says that the answer may be as large as any. */
export type Ask = (
  windows: readonly Window[],
  alone: boolean,
) => Promise<{ readonly found: readonly Answered[]; readonly weight: number }>;

/** The most hits one search is asked for, and the most searches one request holds. */
export const WINDOW = 250;
const WINDOWS = 4;
/** The most rows one request brings: each window but the first begins with the last row of the one before it. */
export const MOST = WINDOWS * (WINDOW - 1) + 1;
/** How many of the rows read last are known by their content. */
const KNOWN = 1_000;
/** How many windows behind the place are looked at for a row that was read. */
const AHEAD = 4;
/** How often the place is looked for without a new row in between. */
const MAX_LOOKS = 6;
/** How many searches one after the other have to bring no further row, where more match, for the server to give no more. */
const MAX_IDLE = 3;
/** How often one page begins the read again, which reads up to `KNOWN` rows once more. */
const MAX_AGAIN = 6;

const MOVED =
  "Too much of this collection changed while it was read, so the rows behind these cannot be told from those shown. Run it again, with a limit or a filter.";
const NO_ID =
  "Each row needs its id here. Take id, and a name with a star that covers it, out of exclude_fields, or use an API key that does not leave it out.";

/** A row that was read, and where it stood. */
interface Anchor {
  readonly id: string;
  readonly hash: string;
  readonly at: number;
}

interface State {
  /** The place behind the last row read. */
  readonly at: number;
  /** The last row read that is not curated, or undefined where none was. */
  readonly anchor: Anchor | undefined;
  /** The content of each row read last, by its id, the newest last. */
  readonly known: ReadonlyMap<string, string>;
  /** The same of those an earlier pass read, where the read began again and has not come to them yet. */
  readonly earlier: ReadonlyMap<string, string>;
  /** Whether a row before the place may be one that is not known: some were forgotten, or `offset` passed them over. */
  readonly forgot: boolean;
  /** How often the place was looked for since a new row came. */
  readonly looks: number;
  /** How many searches in a row had fewer hits than they were asked for and none that was not read, though more match. */
  readonly idle: number;
  /** How often the page at hand began the read again. */
  readonly again: number;
  readonly found: number;
  readonly cut: boolean;
  readonly ended: boolean;
}

/** One part of a read: the hits that were not read before. */
export interface Followed {
  readonly hits: readonly Hit[];
  readonly weight: number;
}

/** A read that fails leaves it where it was. */
export interface Follower {
  /** Reads on, for at most about `count` rows. */
  next(ask: Ask, count: number): Promise<Followed>;
  /** Goes on from here whatever this one does meanwhile. */
  copy(): Follower;
  readonly at: number;
  readonly found: number;
  /** Whether the server stopped a search after its time. */
  readonly cut: boolean;
  /** Whether nothing is left to read. */
  readonly ended: boolean;
  /** About what it keeps in memory. */
  readonly weight: number;
}

function idOf({ document }: Hit): string {
  const id: unknown = Object.hasOwn(document, "id") ? document.id : undefined;
  if (typeof id !== "string") throw new TypesenseError("query", NO_ID);
  return id;
}

const hashOf = (document: JsonObject): string => createHash("sha1").update(JSON.stringify(document)).digest("base64");

/** About what one known row takes beside its id. */
const KNOWN_BYTES = 150;

/** Whether the row `id` was read with this content. */
const isKnown = ({ known, earlier }: State, id: string, hash: string): boolean =>
  (known.get(id) ?? earlier.get(id)) === hash;

/** `state` behind the rows of a window that begins at `offset`, and those of its rows that were not read before. */
function behind(
  state: State,
  { hits, found, cut }: Answered,
  { offset, limit }: Window,
): { readonly state: State; readonly fresh: readonly Hit[] } {
  const known = new Map(state.known);
  const earlier = new Map(state.earlier);
  const fresh: Hit[] = [];
  const { again } = state;
  let { anchor, forgot } = state;
  for (const [place, hit] of hits.entries()) {
    const id = idOf(hit);
    const hash = hashOf(hit.document);
    if (!isKnown(state, id, hash)) fresh.push(hit);
    known.delete(id);
    earlier.delete(id);
    known.set(id, hash);
    if (!hit.curated) anchor = { id, hash, at: offset + place };
  }
  for (const id of known.keys()) {
    if (known.size <= KNOWN) break;
    known.delete(id);
    forgot = true;
  }
  const looks = fresh.length > 0 ? 0 : state.looks;
  const at = offset + hits.length;
  const isShort = hits.length < limit;
  // A document that is deleted while the server searches is counted and not among the hits, so a short window alone is
  // no end of them.
  const idle = isShort && at < found && fresh.length === 0 ? state.idle + 1 : 0;
  const ended = cut || (isShort && (at >= found || idle >= MAX_IDLE));
  return {
    state: { at, anchor, known, earlier, forgot, looks, idle, again, found, cut, ended },
    fresh,
  };
}

/** Whether `hit` is the row `anchor`, with the same content. */
const isAnchor = (hit: Hit | undefined, anchor: Anchor): boolean =>
  hit !== undefined && !hit.curated && idOf(hit) === anchor.id && hashOf(hit.document) === anchor.hash;

/**
 * The last known row before the first unknown one, or undefined where the first row is not known: others that were not
 * read may stand further up then, and a known one behind them may have been moved there by itself. The rows before the
 * place `start` were not asked for, so they are passed.
 */
function anchorIn(hits: readonly Hit[], offset: number, state: State, start: number): Anchor | undefined {
  let last: Anchor | undefined;
  for (const [place, hit] of hits.entries()) {
    if (hit.curated) continue;
    const id = idOf(hit);
    const hash = hashOf(hit.document);
    if (isKnown(state, id, hash)) last = { id, hash, at: offset + place };
    else if (last !== undefined || offset + place >= start) break;
  }
  return last;
}

/** A read that went further: where it stands, and the rows it brought. */
interface Step {
  readonly state: State;
  readonly hits: readonly Hit[];
  readonly weight: number;
}

/**
 * Finds the place where the read goes on, and reads what stands behind it in the same window, since another request
 * may find it moved again. `size` is the most rows of a window.
 */
async function lookedFor(ask: Ask, state: State, { start, size }: { start: number; size: number }): Promise<Step> {
  const { at, forgot } = state;
  const around = [Math.max(0, at - size), ...Array.from({ length: AHEAD }, (_, nth) => at + nth * size)];
  // Where every row that was read is known, one window tells enough only if it holds them all.
  for (const offset of forgot ? around : at - size <= start ? [start] : []) {
    // oxlint-disable-next-line no-await-in-loop -- the next window is asked for only where this one holds no known row.
    const { found, weight } = await ask([{ offset, limit: size }], true);
    const answered = found[0] as Answered;
    // The rows that are missing move the others, so no place is right.
    if (answered.cut) return { state: { ...state, cut: true, ended: true }, hits: [], weight };
    const anchor = anchorIn(answered.hits, offset, state, start);
    if (anchor === undefined) continue;
    const before = anchor.at - offset;
    const window = { offset: anchor.at, limit: size - before };
    const next = behind(state, { ...answered, hits: answered.hits.slice(before) }, window);
    return { state: next.state, hits: next.fresh, weight };
  }
  if (forgot || state.again >= MAX_AGAIN) throw new TypesenseError("query", MOVED);
  // So the read begins again and leaves the known ones out.
  const earlier = new Map([...state.earlier, ...state.known]);
  const again = state.again + 1;
  return { state: { ...state, anchor: undefined, at: start, known: new Map(), earlier, again }, hits: [], weight: 0 };
}

/** Reads the hits from number `start` on. `windowOf` says how many hits the server gives to one search. */
export function createFollower(start: number, windowOf: () => number): Follower {
  const from = (initial: State): Follower => {
    let state = initial;

    /** Reads at the place, or answers undefined where its anchor is not there any more. */
    async function readOn(ask: Ask, count: number): Promise<Followed | undefined> {
      const size = windowOf();
      const { anchor } = state;
      // Where the curated rows behind the last other one fill a window, nothing can be held against them.
      const held = anchor !== undefined && state.at - anchor.at < size ? anchor : undefined;
      let offset = held?.at ?? state.at;
      let wanted = count + state.at - offset;
      const windows: Window[] = [];
      while (windows.length < WINDOWS && wanted > 0) {
        const limit = Math.min(size, wanted);
        windows.push({ offset, limit });
        offset += limit - 1;
        wanted -= limit - 1;
        // The last row of a window is the first of the next, so one that is left is no row of its own.
        if (wanted === 1 || size === 1) break;
      }
      const { found, weight } = await ask(windows, count === 1);
      let reached = state;
      const hits: Hit[] = [];
      for (const [nth, window] of windows.entries()) {
        const answered = found[nth] as Answered;
        const anchored = nth === 0 ? held : reached.anchor;
        if (nth > 0 && anchored?.at !== window.offset) break;
        if (anchored !== undefined && !isAnchor(answered.hits[0], anchored)) {
          if (nth > 0) break;
          if (!answered.cut) return undefined;
          reached = { ...reached, cut: true, ended: true };
          break;
        }
        const next = behind(reached, answered, window);
        reached = next.state;
        for (const hit of next.fresh) hits.push(hit);
        if (reached.ended) break;
      }
      state = reached;
      return { hits, weight };
    }

    return {
      async next(ask, count) {
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- the place is looked for only once the read did not go on there.
          const part = await readOn(ask, count);
          if (part !== undefined) return part;
          if (state.looks >= MAX_LOOKS) throw new TypesenseError("query", MOVED);
          const size = Math.min(windowOf(), 8 * (count + 1));
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const looked = await lookedFor(ask, state, { start, size });
          const { hits, weight } = looked;
          state = { ...looked.state, looks: hits.length > 0 ? 0 : state.looks + 1 };
          if (state.ended || hits.length > 0) return { hits, weight };
        }
      },
      copy: () => from({ ...state, again: 0 }),
      get at() {
        return state.at;
      },
      get found() {
        return state.found;
      },
      get cut() {
        return state.cut;
      },
      get ended() {
        return state.ended;
      },
      get weight() {
        let weight = 0;
        for (const rows of [state.known, state.earlier]) {
          for (const id of rows.keys()) weight += id.length + KNOWN_BYTES;
        }
        return weight;
      },
    };
  };
  return from({
    at: start,
    anchor: undefined,
    known: new Map(),
    earlier: new Map(),
    forgot: start > 0,
    looks: 0,
    idle: 0,
    again: 0,
    found: 0,
    cut: false,
    ended: false,
  });
}
