/**
 * A look at the first messages of a queue of ActiveMQ Classic, or at one by its id. The queue's figures are read in front
 * of the look and behind it, in one request: the broker takes messages whose time is over out of the queue as it looks.
 */
import { objectOf, objectsOf } from "../answer";
import { type Reply, valueOf } from "../client";
import type { Browse } from "../command";
import { ActivemqError, noQueue } from "../errors";
import {
  bytesCut,
  expired,
  headOnly,
  headShort,
  MESSAGE_BYTES_CUT,
  moreMatch,
  moreMessages,
  NO_MORE_ON_CLASSIC,
  raiseLimit,
} from "../notices";
import { PRODUCTS } from "../product";
import { askClassic } from "../requests";
import { rowOf } from "../rows";
import { shownSentence } from "../shown";
import type { Bridge, Table } from "../table";
import { countOf, nameOf } from "../values";
import { CLASSIC_COLUMNS, type ClassicMessage, readClassicMessage } from "./message";

const sharedName = (name: string, other: string): ActivemqError =>
  new ActivemqError(
    "query",
    shownSentence(
      `The broker keeps this queue, ${name}, and ${other} under one name, so only ${other} can be looked at here.`,
    ),
  );
const NO_MESSAGE = "This queue holds no message with this id.";
const NO_ID = "This is no id of a message. Copy it from the column id.";

/** The figures of the queue that was asked for: what answers may be another one that is kept under the same name. */
function figuresOf(reply: Reply | undefined, name: string) {
  if (reply?.refusal?.reason === "missing") throw noQueue(name);
  const figures = objectOf(valueOf(reply));
  const own = nameOf(figures.Name);
  if (own !== name) throw sharedName(name, own);
  return { size: countOf(figures.QueueSize), expired: countOf(figures.ExpiredCount) };
}

/** How many messages a browse looks at, where the broker tells it. */
function boundOf(reply: Reply | undefined): number | undefined {
  if (reply?.refusal?.reason === "missing") return undefined;
  const bound = countOf(objectOf(valueOf(reply)).MaxBrowsePageSize);
  return bound > 0 ? bound : undefined;
}

export async function browseClassic({ broker, ask }: Bridge, { queue, limit, filter }: Browse): Promise<Table> {
  const [before, browseBound, browsed, after] = await ask(
    askClassic.figures(broker, queue),
    askClassic.browseBound(broker, queue),
    // The broker cuts its list at this number without a word, so one more than is shown tells whether more follow.
    askClassic.browse(broker, queue, limit + 1, filter),
    askClassic.figures(broker, queue),
  );
  const first = figuresOf(before, queue);
  const found = objectsOf(valueOf(browsed));
  const { size, expired: expiredNow } = figuresOf(after, queue);
  const bound = boundOf(browseBound);
  const messages: readonly ClassicMessage[] = found
    .slice(0, limit)
    .map((message, at) => readClassicMessage(message, at + 1));

  const shown = messages.length;
  const { mostMessages } = PRODUCTS.activemq;
  const notices: string[] = [];
  if (filter !== undefined) {
    if (found.length > limit) notices.push(moreMatch(shown));
    if (size > (bound ?? mostMessages)) notices.push(headOnly(bound, size));
  } else if (shown === limit && size > shown) {
    const isMost = limit >= mostMessages || (bound !== undefined && shown >= bound);
    notices.push(moreMessages(shown, size, isMost ? NO_MORE_ON_CLASSIC : raiseLimit(mostMessages)));
  } else if (shown < size) notices.push(headShort(shown, size));
  const gone = expiredNow - first.expired;
  if (gone > 0) notices.push(expired(gone));
  const cut = messages.filter((each) => each.cut).length;
  if (cut > 0) notices.push(bytesCut(cut));
  return { columns: CLASSIC_COLUMNS, rows: messages.map(({ cells }) => rowOf(CLASSIC_COLUMNS, cells)), notices };
}

/** One message of a queue by the id a browse shows. */
export async function messageOfClassic({ broker, ask }: Bridge, queue: string, id: string): Promise<Table> {
  const [figures, reply] = await ask(askClassic.figures(broker, queue), askClassic.message(broker, queue, id));
  figuresOf(figures, queue);
  if (reply?.refusal?.reason === "not-a-number") throw new ActivemqError("query", NO_ID);
  const value = valueOf(reply);
  if (value === null) throw new ActivemqError("query", NO_MESSAGE);
  const { cells, cut } = readClassicMessage(objectOf(value), 1);
  return { columns: CLASSIC_COLUMNS, rows: [rowOf(CLASSIC_COLUMNS, cells)], notices: cut ? [MESSAGE_BYTES_CUT] : [] };
}
