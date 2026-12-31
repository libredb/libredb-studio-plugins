/**
 * The messages of one topic, part by part: the entries of its ledgers one after another, eight side by side, a batch
 * taken apart. Each part goes on behind the last message of the one before it, so nothing is missed or read twice
 * while a client writes to the topic, also where a page ends inside a batch.
 */
import { figureOf, memberOf, wholeOf } from "./answer";
import { ENTRIES_AT_ONCE } from "./client";
import { rowsOf, sizeOf, unansweredRow } from "./entry";
import { PulsarError } from "./errors";
import {
  lastPlace,
  type Ledger,
  LEDGER_BYTES,
  type Place,
  placeBefore,
  placeBehind,
  placeOf,
  placesFrom,
  type Span,
  spanOf,
  startOfLedger,
} from "./ledgers";
import type { Topic } from "./names";
import { count, type Tally } from "./notices";
import type { Part, Reading, Row, RunContext } from "./pages";
import { topicToRead } from "./partitions";
import type { MessagesRequest, Start } from "./request";

/** The most rows of one part, and about how much its rows take in memory before it ends. */
const PART_ROWS = 1_000;
const PART_WEIGHT = 32 * 1_048_576;
/** The most one run receives of entries. */
const RUN_BYTES = 64 * 1_048_576;
/** Entries without an answer a run takes before it fails. */
const MAX_UNANSWERED = 8;

const TOO_MANY_UNANSWERED =
  "The server left too many messages of this page unanswered. Start behind them with from and an id.";

/** What stays the same from part to part. */
interface TopicRead {
  readonly topic: Topic;
  readonly partition: number | undefined;
  readonly span: Span;
}

const requestAt = ({ topic, span }: TopicRead, { at, entry }: Place) => ({
  topic,
  ledger: (span[at] as Ledger).id,
  entry,
});

function noteUnanswered(context: RunContext): void {
  context.unanswered += 1;
  if (context.unanswered > MAX_UNANSWERED) throw new PulsarError("database", TOO_MANY_UNANSWERED);
}

/** The next part from `from` on, undefined behind the last message. `before` is what came up on the way there. */
function partFrom(read: TopicRead, from: Place | undefined, before: Tally = {}): Reading {
  return async (context, wanted): Promise<Part> => {
    const { span, partition } = read;
    const most = Math.min(wanted, PART_ROWS);
    const tally: Tally = { ...before };
    const rows: Row[] = [];
    let weight = 0;
    let next = from;

    /** Takes the rows of a round and answers where the read goes on. */
    async function takeRound(places: readonly Place[]): Promise<Place | undefined> {
      const opening = await context.openingFor(read.topic);
      const answers = await Promise.all(
        places.map((place) => context.reader.entry({ name: "entry", ...requestAt(read, place) }, opening)),
      );
      let gone = -1;
      for (const [index, place] of places.entries()) {
        const answer = answers[index];
        const { ledger, entry } = requestAt(read, place);
        const id = `${ledger}:${entry}`;
        if (answer === undefined || answer === "gone") {
          gone = place.at;
          count(tally, "gone");
        } else if (answer === "unanswered") {
          noteUnanswered(context);
          count(tally, "unanswered");
          rows.push(unansweredRow({ id, partition }));
        } else {
          context.received += answer.body.length;
          const room = { skip: place.skip, rows: most - rows.length, weight: PART_WEIGHT - weight };
          const found = rowsOf(answer, { id, partition, search: context.search }, room, tally);
          rows.push(...found.rows);
          weight += found.weight;
          if (found.next !== undefined) return { ...place, skip: found.next };
        }
        const isFull = rows.length >= most || weight >= PART_WEIGHT;
        if (isFull && place.at !== gone) return placeBehind(span, place);
      }
      const last = places.at(-1) as Place;
      return last.at === gone ? startOfLedger(span, last.at + 1) : placeBehind(span, last);
    }

    const isSpent = (): boolean => context.received >= RUN_BYTES;
    while (next !== undefined && rows.length < most && weight < PART_WEIGHT && !isSpent()) {
      // oxlint-disable-next-line no-await-in-loop -- each round starts where the one before it ended.
      next = await takeRound(placesFrom(span, next, Math.min(ENTRIES_AT_ONCE, most - rows.length)));
    }
    const ends = next !== undefined && isSpent() && rows.length < wanted;
    if (ends) count(tally, "page-ends-early");
    return {
      rows,
      next: next === undefined ? undefined : partFrom(read, next),
      tally,
      ends,
      weight: weight + span.length * LEDGER_BYTES,
    };
  };
}

/**
 * The place of the message `limit` before the end, which only the entries themselves tell: how many messages one holds
 * stands in the headers of its answer, so a HEAD of each is enough. It may be inside a batch.
 *
 * A HEAD is answered without a reason, and one of an entry that was deleted looks like one of an entry the server fails
 * on. So an entry that seems to be gone is asked for as itself before the rest of its ledger is passed over.
 */
async function placeFromEnd(
  context: RunContext,
  read: TopicRead,
  limit: number,
  tally: Tally,
): Promise<Place | undefined> {
  const { span } = read;
  const opening = await context.openingFor(read.topic);
  let [found, unanswered, gone] = [0, 0, -1];
  let first: Place | undefined;
  let next = lastPlace(span);
  while (next !== undefined && found < limit) {
    const places = placesFrom(span, next, Math.min(ENTRIES_AT_ONCE, limit - found), placeBefore);
    // oxlint-disable-next-line no-await-in-loop -- how far to go back is known once these have answered.
    const answers = await Promise.all(
      places.map((place) => context.reader.entry({ name: "entry-head", ...requestAt(read, place) }, opening)),
    );
    for (const [index, place] of places.entries()) {
      let answer = answers[index];
      if (answer === "gone" && place.at !== gone) {
        // oxlint-disable-next-line no-await-in-loop -- one entry of a ledger, whose others are then passed over.
        answer = await context.reader.entry({ name: "entry", ...requestAt(read, place) }, opening);
      }
      if (answer === "unanswered" && (unanswered += 1) > MAX_UNANSWERED) {
        throw new PulsarError("database", TOO_MANY_UNANSWERED);
      }
      if (answer === "gone") {
        gone = place.at;
        count(tally, "gone");
      }
      const size = answer === undefined || answer === "gone" ? 0 : answer === "unanswered" ? 1 : sizeOf(answer.headers);
      found += size;
      if (size > 0) first = { ...place, skip: Math.max(0, found - limit) };
      if (found >= limit) return first;
    }
    const last = places.at(-1) as Place;
    next = last.at === gone ? lastPlace(span.slice(0, gone)) : placeBefore(span, last);
  }
  return first;
}

async function placeAtTime(context: RunContext, { topic, span }: TopicRead, ms: number): Promise<Place | undefined> {
  const found = await context.reader.open({ name: "at-time", topic, ms }, await context.openingFor(topic));
  // Without a message before that time some versions answer -1 for both, and others the first entry.
  if (figureOf(memberOf(found, "ledgerId")) === -1) return startOfLedger(span, 0);
  const [ledger, entry] = [wholeOf(memberOf(found, "ledgerId")), wholeOf(memberOf(found, "entryId"))];
  return ledger === undefined || entry === undefined ? undefined : placeOf(span, { ledger, entry, batch: 0 });
}

function startPlace(
  context: RunContext,
  read: TopicRead,
  from: Start,
  limit: number,
  tally: Tally,
): Promise<Place | undefined> {
  switch (from.at) {
    case "first":
      return Promise.resolve(startOfLedger(read.span, 0));
    case "id":
      return Promise.resolve(placeOf(read.span, from.id));
    case "time":
      return placeAtTime(context, read, from.ms);
    case "last":
      return placeFromEnd(context, read, limit, tally);
  }
}

export function readMessages({ topic: named, partition, from, limit = 1 }: MessagesRequest): Reading {
  return async (context, wanted) => {
    const topic = await topicToRead(context.reader, named, partition);
    // What the topic is made of is asked for before it is opened and then once it is, one after another.
    const span = spanOf(await context.reader.open({ name: "ledgers", topic }, await context.openingFor(topic)));
    const read = { topic, partition, span };
    const before: Tally = {};
    const start = await startPlace(context, read, from, limit, before);
    return partFrom(read, start, before)(context, wanted);
  };
}
