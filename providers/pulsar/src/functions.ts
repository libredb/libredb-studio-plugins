/**
 * The package's function table, and the requests Studio writes for an object of the tree. A click on a topic reads its
 * last messages. A topic with partitions is read one by one, so its request names the first.
 */
import type { DialectRequestColumn, DialectRowActionScope } from "@libredb/provider-sdk/calls";
import { pulsarConfirmation } from "./confirmation";
import { shownSentence } from "./shown";

/** The topic in JSON's quotes, with each character that is drawn as nothing or moves the text written as its escape. */
const quoted = (path: readonly string[]): string => shownSentence(JSON.stringify(path.join("/")));

/** Whether the topic has partitions, which the columns tell: the kind is not handed to these two. */
const ofPartition = (columns: readonly DialectRequestColumn[]): string =>
  columns.some(({ name }) => name === "partition") ? ', "partition": 0' : "";

export function pulsarTable(path: readonly string[], columns: readonly DialectRequestColumn[]): string {
  return `{"messages": {"topic": ${quoted(path)}${ofPartition(columns)}, "from": "last", "limit": 50}}`;
}

export function pulsarSelect(path: readonly string[], columns: readonly DialectRequestColumn[]): string {
  return `{"messages": {"topic": ${quoted(path)}${ofPartition(columns)}, "from": "first"}}`;
}

/** The request of a row's action, called with an action the manifest states for the object's kind. */
export function pulsarRowAction(path: readonly string[], actionId: string, { kind }: DialectRowActionScope): string {
  if (actionId !== "subscriptions") throw new Error("The tree of Pulsar has no such action.");
  return `{"subscriptions": {"topic": ${quoted(path)}${kind === "partitioned_topic" ? ', "partition": 0' : ""}}}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const PULSAR_FUNCTIONS = Object.freeze({
  pulsar: Object.freeze({ pulsarTable, pulsarSelect, pulsarRowAction, pulsarConfirmation }),
});
