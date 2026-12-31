/**
 * How a read of documents goes on from part to part while others write to the index. The server answers by number, and
 * keeps the order of the documents that are left as they are: a document that is deleted moves those behind it up, and
 * one that is added may stand before the place the read has reached. So behind each part the read asks when the index
 * was last written to. Where that is another time than before, it looks at the ids of all places it has passed: one
 * that was not read has moved there and is read by its id.
 *
 * The place only goes forward, so a read ends unless the index grows faster than it is read. The ids that were read are kept, by which a document
 * that is met again is left out. Where they are more than are kept, only an index that nobody has written to since the
 * read began is read on.
 */
import { isObject, type JsonObject, memberOf } from "./answer";
import type { Send } from "./client";
import { idOf, valueAt } from "./documents-form";
import { isTooLarge, MeilisearchError, notMeilisearch } from "./errors";
import { boundOf, type Part, type Reader } from "./pages";
import type { MeilisearchRequest } from "./routes";
import { documentsIn } from "./rows";

/** The most ids a look reads. One answer holds them all, so it shows the index as it was at one time. */
const LOOK = 110_000;
const NOT_COUNTED =
  "The index was written to while more documents were read than this read keeps count of, so it cannot tell which of them it has shown. Run it again, or read by ids or a filter.";
/** About what an id takes beside its characters. */
const ID_BYTES = 48;

export interface KeptIds {
  readonly count: number;
  readonly characters: number;
}
const KEPT: KeptIds = { count: 100_000, characters: 8 * 1_048_576 };

/** What a read of documents asks for, whatever its part. */
export interface Reading {
  readonly index: string;
  /** The index's primary key. */
  readonly key: string;
  /** When the index was last written to, as it was looked at before the read. */
  readonly updatedAt: string;
  /** The request's `filter`, `sort` and `fields`, those it has. */
  readonly body: JsonObject;
}

/** The ids a read has met, the oldest let go of first. */
interface ReadIds {
  has(id: string): boolean;
  add(ids: Iterable<string>): void;
  /** Says that an id which was passed is not here. */
  lack(): void;
  copy(): ReadIds;
  /** Whether an id that was passed is not here. */
  readonly letGo: boolean;
  readonly weight: number;
}

function createReadIds(kept: KeptIds, from: Iterable<string> = [], hasLetGo = false): ReadIds {
  const read = new Set<string>(from);
  let characters = 0;
  for (const id of read) characters += id.length;
  let letGo = hasLetGo;
  return {
    has: (id) => read.has(id),
    add(ids) {
      for (const id of ids) {
        if (read.has(id)) continue;
        read.add(id);
        characters += id.length;
      }
      for (const id of read) {
        if (read.size <= kept.count && characters <= kept.characters) break;
        read.delete(id);
        characters -= id.length;
        letGo = true;
      }
    },
    lack() {
      letGo = true;
    },
    copy: () => createReadIds(kept, read, letGo),
    get letGo() {
      return letGo;
    },
    get weight() {
      return characters + read.size * ID_BYTES;
    },
  };
}

interface Place {
  /** Where the next part starts. */
  readonly offset: number;
  /** When the index was last written to as every document before `offset` was known to be read or to have moved. */
  readonly settled: string;
  /** The ids found before `offset` that are still to be read. */
  readonly moved: readonly string[];
  /** Whether nothing stands behind `offset`. */
  readonly ended: boolean;
}

/** `document` without its primary key, which was asked for beside the fields the request names. */
function without(document: JsonObject, key: string): JsonObject {
  const members = Object.entries(document).flatMap(([name, value]): [string, unknown][] => {
    if (name === key) return [];
    if (!isObject(value) || !key.startsWith(`${name}.`)) return [[name, value]];
    const inner = without(value, key.slice(name.length + 1));
    return Object.keys(inner).length === 0 ? [] : [[name, inner]];
  });
  return Object.fromEntries(members);
}

/** The fields to ask for, and whether the primary key is one the request does not name. */
function fieldsOf({ body, key }: Reading): { readonly fields: unknown; readonly added: boolean } {
  const { fields } = body;
  if (!Array.isArray(fields) || !fields.every((name) => typeof name === "string")) return { fields, added: false };
  const named = fields.some((name: string) => name === key || key.startsWith(`${name}.`));
  return { fields: named ? fields : [...fields, key], added: !named };
}

/** Reads the documents of `reading` from its row `offset` on. */
export function followingReader(send: Send, reading: Reading, offset: number, kept: KeptIds = KEPT): Reader {
  const start: Place = { offset, settled: reading.updatedAt, moved: [], ended: false };
  return readerAt(send, reading, start, createReadIds(kept), offset > 0);
}

/** `unmarked` says that the documents before the text's own offset are still to be told from those behind it. */
function readerAt(send: Send, reading: Reading, from: Place, read: ReadIds, unmarked: boolean): Reader {
  const { index, key, body } = reading;
  const { fields, added } = fieldsOf(reading);
  let place = from;
  let toMark = unmarked;

  async function fetched(asked: JsonObject, most: number, bound: Pick<MeilisearchRequest, "maxMib"> = {}) {
    const answer = await send({ route: "fetch", index, body: JSON.stringify(asked), ...bound });
    const documents = documentsIn(answer.body, "results", most);
    const ids = documents.map((document) => {
      const id = idOf(valueAt(document, key));
      if (id === undefined) throw notMeilisearch();
      return id;
    });
    return { documents, ids, weight: answer.weight };
  }

  const writtenAt = async (): Promise<string> => updatedAtIn((await send({ route: "index", index })).body);

  /** The ids in the first `most` places at one time, or undefined where those are more than one answer holds. */
  async function idsBefore(most: number): Promise<ReadonlySet<string> | undefined> {
    if (Number.isFinite(most) && most > LOOK) return undefined;
    const limit = Math.min(most, LOOK);
    try {
      const { ids } = await fetched({ ...body, fields: [key], offset: 0, limit }, limit);
      return ids.length === limit && limit < most ? undefined : new Set(ids);
    } catch (error) {
      if (!isTooLarge(error)) throw error;
      return undefined;
    }
  }

  /**
   * The unread ids before `to` that are not `here`, or in all places for a read that has come to its end. They are
   * asked for at one time, so a document that nobody touches is among them whatever others write meanwhile.
   */
  async function movedBefore(to: number, here: ReadonlySet<string>): Promise<readonly string[]> {
    const seen = await idsBefore(to);
    if (seen === undefined) throw new MeilisearchError("query", NOT_COUNTED);
    return [...seen].filter((id) => !read.has(id) && !here.has(id));
  }

  /** `documents` as the part they are, once the place and the ids are set to what is behind them. */
  function partOf(documents: readonly JsonObject[], weight: number): Part {
    return { rows: added ? documents.map((document) => without(document, key)) : documents, weight };
  }

  /** The documents that moved, which their ids find wherever they stand now. */
  async function nextMoved(count: number): Promise<Part> {
    const ids = place.moved.slice(0, count);
    const { filter } = body;
    const asked = { ids, limit: ids.length, ...(filter === undefined ? {} : { filter }), fields };
    const { documents, weight } = await fetched(asked, ids.length, boundOf(ids.length));
    read.add(ids);
    place = { ...place, moved: place.moved.slice(ids.length) };
    return partOf(documents, weight);
  }

  async function nextInOrder(count: number, last: boolean): Promise<Part> {
    // A read of one part has no part to tell its documents from.
    const single = last && (toMark || place.offset === 0);
    if (toMark && !single) {
      const before = await idsBefore(place.offset);
      if (before === undefined) read.lack();
      else read.add(before);
      toMark = false;
    }
    const asked = { ...body, fields, offset: place.offset, limit: count };
    const { documents, ids, weight } = await fetched(asked, count, boundOf(count));
    const offset = place.offset + ids.length;
    const ended = ids.length < count;
    let { settled } = place;
    let moved: readonly string[] = [];
    if (!single) {
      const now = await writtenAt();
      if (now !== reading.updatedAt && read.letGo) throw new MeilisearchError("query", NOT_COUNTED);
      if (now !== settled) moved = await movedBefore(ended ? Number.POSITIVE_INFINITY : offset, new Set(ids));
      // What is written behind this question makes the next part look again.
      settled = now;
    }
    const fresh = documents.filter((_document, at) => !read.has(ids[at] as string));
    read.add(ids);
    place = { offset, settled, moved, ended };
    return partOf(fresh, weight);
  }

  return {
    next: (count, last) => (place.moved.length > 0 ? nextMoved(count) : nextInOrder(count, last)),
    get ended() {
      return place.ended && place.moved.length === 0;
    },
    whole: true,
    get weight() {
      return read.weight;
    },
    onward: (other) => readerAt(other, reading, place, read.copy(), toMark),
  };
}

/** When an index was last written to, as the server's answer about it says. */
export function updatedAtIn(body: unknown): string {
  const updatedAt = memberOf(body, "updatedAt");
  if (typeof updatedAt !== "string") throw notMeilisearch();
  return updatedAt;
}
