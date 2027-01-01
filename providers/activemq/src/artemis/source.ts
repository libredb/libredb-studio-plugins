/** An address of Artemis as one document: the settings that apply to it, its queues and its diverts. */
import { objectOf, objectsOf, parseAnswer } from "../answer";
import { BOUNDS } from "../bounds";
import { type Reply, valueOf } from "../client";
import { notBridge } from "../errors";
import { askArtemis } from "../requests";
import { type Bridge, column, entryCells } from "../table";
import { cellOf, flagOf, textOf, wordOf } from "../values";
import { pageOf } from "./lists";

const QUEUE = [
  column("name", "string", "name", textOf),
  column("routing_type", "string", "routingType", textOf),
  column("filter", "string", "filter", wordOf),
  column("durable", "boolean", "durable", flagOf),
];
const DIVERT = [
  column("name", "string", "UniqueName", textOf),
  column("forwards_to", "string", "ForwardingAddress", textOf),
  column("filter", "string", "Filter", wordOf),
  column("exclusive", "boolean", "Exclusive", cellOf),
  column("routing_type", "string", "RoutingType", textOf),
];

/** The entries of a reading of several MBeans: a broker that has none of them answers that there is nothing. */
function beansOf(reply: Reply | undefined) {
  if (reply?.refusal?.reason === "missing") return [];
  return objectsOf(Object.values(objectOf(valueOf(reply))));
}

export async function addressSource({ broker, ask }: Bridge, address: string): Promise<object> {
  const most = BOUNDS.clients;
  const [settings, queues, diverts] = await ask(
    askArtemis.settings(broker, address),
    askArtemis.queuesOf(broker, address, most + 1),
    askArtemis.diverts(broker, address),
  );
  const written = valueOf(settings);
  if (typeof written !== "string") throw notBridge();
  const { entries } = pageOf(valueOf(queues));
  return {
    settings: objectOf(parseAnswer(written)),
    queues: entries.slice(0, most).map((entry) => entryCells(QUEUE, entry)),
    ...(entries.length > most ? { more: true } : {}),
    diverts: beansOf(diverts).map((entry) => entryCells(DIVERT, entry)),
  };
}
