/**
 * A look at the first messages of a queue of Artemis. A queue is found by its name, since its MBean is named with its
 * address and its routing type as well, and the look and the queue's figures go out together.
 */
import { objectOf, objectsOf } from "../answer";
import { BOUNDS } from "../bounds";
import { type Reply, valueOf } from "../client";
import type { Browse } from "../command";
import { noQueue, notBridge } from "../errors";
import {
  away,
  bytesFull,
  large,
  moreMatch,
  moreMessages,
  onlyFirst,
  raiseLimit,
  textCut,
  unreadable,
} from "../notices";
import { PRODUCTS } from "../product";
import { type ArtemisQueue, askArtemis } from "../requests";
import { rowOf } from "../rows";
import type { Bridge, Table } from "../table";
import { countOf, nameOf } from "../values";
import { pageOf } from "./lists";
import { ARTEMIS_COLUMNS, type ArtemisMessage, readArtemisMessage } from "./message";

async function queueNamed({ broker, ask }: Bridge, name: string): Promise<ArtemisQueue> {
  const [reply] = await ask(askArtemis.queueNamed(broker, name));
  const { entries } = pageOf(valueOf(reply));
  const found = entries.find((entry) => entry.name === name);
  if (found === undefined) throw noQueue(name);
  const routing = nameOf(found.routingType).toLowerCase();
  if (routing !== "anycast" && routing !== "multicast") throw notBridge();
  return { address: nameOf(found.address), routing, queue: name };
}

/** A message at its position, or one the broker did not write. */
type Place = ArtemisMessage | undefined;

const isUnwritten = (reply: Reply | undefined): boolean => reply?.refusal?.reason === "not-a-number";

/** Each of the first `count` messages by a look of its own, sent together. */
async function oneByOne({ broker, ask }: Bridge, queue: ArtemisQueue, count: number, filter: string | undefined) {
  const looks = Array.from({ length: count }, (_, at) => askArtemis.browse(broker, queue, at + 1, 1, filter));
  const places: Place[] = [];
  for (const [at, reply] of (await ask(...looks)).entries()) {
    if (isUnwritten(reply)) places.push(undefined);
    else {
      const [message] = objectsOf(valueOf(reply));
      if (message === undefined) break;
      places.push(readArtemisMessage(message, at + 1));
    }
  }
  return places;
}

export async function browseArtemis(bridge: Bridge, { queue: name, limit, filter }: Browse): Promise<Table> {
  const { broker, ask } = bridge;
  const queue = await queueNamed(bridge, name);
  // One more than is shown tells whether more follow.
  const [figuresReply, page] = await ask(
    askArtemis.figures(broker, queue),
    askArtemis.browse(broker, queue, 1, limit + 1, filter),
  );
  if (figuresReply?.refusal?.reason === "missing") throw noQueue(name);
  const figures = objectOf(valueOf(figuresReply));
  const unwritten = isUnwritten(page);
  const most = unwritten ? Math.min(limit, BOUNDS.looks - 1) : limit;
  const places: readonly Place[] = unwritten
    ? await oneByOne(bridge, queue, most + 1, filter)
    : objectsOf(valueOf(page)).map((message, at) => readArtemisMessage(message, at + 1));

  const shown = places.slice(0, most);
  const messages = shown.filter((place) => place !== undefined);
  const notices: string[] = [];
  if (places.length > most) {
    if (filter !== undefined) notices.push(moreMatch(most));
    else if (most < limit) notices.push(onlyFirst(most));
    else {
      const { mostMessages } = PRODUCTS.artemis;
      const all = Math.max(countOf(figures.MessageCount), places.length);
      notices.push(
        moreMessages(most, all, limit < mostMessages ? raiseLimit(mostMessages) : "Pick messages with where."),
      );
    }
  }
  const [delivering, scheduled] = [countOf(figures.DeliveringCount), countOf(figures.ScheduledCount)];
  if (delivering > 0 || scheduled > 0) notices.push(away(delivering, scheduled));
  const [cut, big] = [messages.filter((each) => each.cut).length, messages.filter((each) => each.large).length];
  if (cut > 0) notices.push(textCut(cut));
  const full = messages.filter((each) => each.full).length;
  if (full > 0) notices.push(bytesFull(full));
  if (big > 0) notices.push(large(big));
  const missing = shown.flatMap((place, at) => (place === undefined ? [at + 1] : []));
  if (missing.length > 0) notices.push(unreadable(missing));
  return {
    columns: ARTEMIS_COLUMNS,
    rows: shown.map((place, at) =>
      rowOf(ARTEMIS_COLUMNS, place?.cells ?? { position: at + 1, body_form: "not shown by the broker" }),
    ),
    notices,
  };
}
