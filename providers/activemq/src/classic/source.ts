/** A topic or a durable subscription of ActiveMQ Classic as one document: the row its list has of it. */
import type { JsonObject } from "../answer";
import { notThere } from "../errors";
import { askClassic } from "../requests";
import { type Bridge, entryCells } from "../table";
import { beansOf, classicSubscriptions, durableOf, SUBSCRIPTIONS, subscriptionName, TOPICS } from "./lists";

/** The entry a path names, which may be gone since the tree was drawn. */
function found(entry: JsonObject | undefined, kind: string, name: string): JsonObject {
  if (entry === undefined) throw notThere(`There is no ${kind} ${name}.`);
  return entry;
}

export async function topicSource({ broker, ask }: Bridge, name: string): Promise<object> {
  const [topics, subscriptions] = await ask(askClassic.topics(broker), askClassic.subscriptions(broker));
  const topic = beansOf(topics).find((each) => each.Name === name);
  return {
    ...entryCells(TOPICS.columns, found(topic, "topic", name)),
    subscriptions: durableOf(subscriptions)
      .filter((each) => each.DestinationName === name)
      .map((each) => entryCells(SUBSCRIPTIONS.columns, each)),
  };
}

export async function subscriptionSource(bridge: Bridge, name: string): Promise<object> {
  const entry = (await classicSubscriptions(bridge)).find((each) => subscriptionName(each) === name);
  return entryCells(SUBSCRIPTIONS.columns, found(entry, "subscription", name));
}
