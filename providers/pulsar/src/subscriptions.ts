/** The subscriptions of a topic: what each takes, and how far it has come. Only an open topic can tell. */
import { figureOf, isObject, memberOf } from "./answer";
import type { Reading, Row } from "./pages";
import { topicToRead } from "./partitions";
import type { SubscriptionsRequest } from "./request";
import { shownFigure, shownMoment } from "./values";

export const SUBSCRIPTION_COLUMNS = Object.freeze([
  "name",
  "type",
  "durable",
  "waiting_entries",
  "delayed",
  "consumers",
  "rate_out",
  "last_consumed",
  "last_acknowledged",
]);

/** What a row of a subscription takes in memory. */
const ROW_BYTES = 512;
const WORD = /^\w{1,64}$/;

function rowOf([name, subscription]: readonly [string, unknown]): Row {
  const figure = (member: string) => shownFigure(memberOf(subscription, member));
  const type = memberOf(subscription, "type");
  const durable = memberOf(subscription, "isDurable");
  const consumers = memberOf(subscription, "consumers");
  return [
    name,
    typeof type === "string" && WORD.test(type) ? type : null,
    typeof durable === "boolean" ? durable : null,
    figure("msgBacklog"),
    figure("msgDelayed"),
    Array.isArray(consumers) ? consumers.length : null,
    figureOf(memberOf(subscription, "msgRateOut")) ?? null,
    shownMoment(memberOf(subscription, "lastConsumedTimestamp")),
    shownMoment(memberOf(subscription, "lastAckedTimestamp")),
  ];
}

export function readSubscriptions({ topic: named, partition }: SubscriptionsRequest): Reading {
  return async (context) => {
    const topic = await topicToRead(context.reader, named, partition);
    const stats = await context.reader.open({ name: "stats", topic }, await context.openingFor(topic));
    const subscriptions = memberOf(stats, "subscriptions");
    const rows = (isObject(subscriptions) ? Object.entries(subscriptions) : [])
      .toSorted(([one], [other]) => (one < other ? -1 : 1))
      .map(rowOf);
    const weight = rows.reduce((sum, [name]) => sum + ROW_BYTES + String(name).length * 2, 0);
    return { rows, next: undefined, weight };
  };
}
