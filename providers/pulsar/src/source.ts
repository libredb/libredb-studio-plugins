/**
 * A topic's source: what the server says of it while it stays closed, as JSON. No text of it makes the topic again,
 * and nothing in it is a stored message.
 */
import { indentedJson, type ObjectSourceDocument, type ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { isObject, listOf, memberOf, parseExact, scan } from "./answer";
import type { Reader } from "./client";
import { isMissing, isPermissionRefusal, PulsarError } from "./errors";
import { partitionOf, type Topic, topicText, withoutPartition } from "./names";
import { requireScalable, topicOf, type Topics } from "./objects";
import { hasSubscriptions, readSafety } from "./opening";
import { countPartitions, inPartitions } from "./partitions";
import { HOLDS_SIGN_IN, type Search } from "./withheld";

/** The most characters of one part, with its indentation or without. */
const MAX_SHOWN = 1_048_576;
/** The most partitions and subscriptions of one topic, and the most ledgers of it or of one partition. */
const MAX_NAMED = 256;

const TOO_LONG = "This is longer than 1 MiB of JSON, the most that is shown.";
const NO_SETTINGS =
  "This user may not read the topic's settings, which a tenant administrator may, so each read of messages needs mayOpen in the request.";
const SETTINGS_NOT_KNOWN =
  "The topic's settings cannot be read, so each read of messages needs mayOpen in the request.";
const SCALABLE =
  "A scalable topic keeps its messages in segments, which the admin API does not read. Use a Pulsar client.";
const KEEPS = "The settings keep every message, so a read needs no mayOpen.";
const READINGS = {
  keeps: KEEPS,
  "keeps-but-default": `${KEEPS} The broker's own default for the expiry of subscriptions, which applies here, could not be read.`,
  "may-delete":
    "Once the topic is open, the server may delete messages, subscriptions or the topic by these settings or by an expiry of subscriptions, so a read needs mayOpen.",
} as const;

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const text = indentedJson(value, MAX_SHOWN);
  if (text.length > MAX_SHOWN) return { id, label, unavailable: TOO_LONG };
  return { id, label, text, language: "json", form: "partial", origin: "rendered" };
}

const statement = (id: string, label: string, sentence: string): ObjectSourcePart => ({
  id,
  label,
  unavailable: sentence,
  statement: true,
});

const LEDGER_MEMBERS = ["ledgerId", "entries", "size", "timestamp", "isOffloaded"];

const picked = (from: unknown, members: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(members.map((name) => [name, memberOf(from, name)]).filter(([, value]) => value !== undefined));

/** A subscription's name as the user knows it. The metadata has it encoded as a form's text is. */
function decoded(name: string): string {
  try {
    return decodeURIComponent(name.replaceAll("+", " "));
  } catch {
    return name;
  }
}

type Info = readonly [topic: string, info: unknown];

/**
 * Where a topic's messages are, and who takes them, each part with a sentence where it is not whole. `others` are the
 * partitions whose storage is not shown.
 */
function storageOf(infos: readonly Info[], others: readonly Info[], partitions: number) {
  const partitioned = partitions > 0;
  const shown = infos.map(([topic, info]) => {
    const ledgers = listOf(memberOf(info, "ledgers"));
    return {
      ...(partitioned ? { topic } : {}),
      ...picked(info, ["creationDate", "modificationDate"]),
      ledgers: ledgers.slice(0, MAX_NAMED).map((ledger) => picked(ledger, LEDGER_MEMBERS)),
      ...(ledgers.length > MAX_NAMED ? { more: `${ledgers.length - MAX_NAMED} ledgers more` } : {}),
    };
  });
  const cursors = [...infos, ...others].flatMap(([, info]) => {
    const named = memberOf(info, "cursors");
    return isObject(named) ? Object.keys(named) : [];
  });
  const names = [...new Set(cursors.map(decoded))].toSorted();
  const morePartitions =
    partitions > MAX_NAMED
      ? [
          statement(
            "more-partitions",
            "More partitions",
            `The storage of the first ${MAX_NAMED} of ${partitions} partitions is shown.`,
          ),
        ]
      : [];
  const more =
    names.length > MAX_NAMED
      ? [
          statement(
            "more-subscriptions",
            "More subscriptions",
            `The first ${MAX_NAMED} of ${names.length} subscriptions are shown.`,
          ),
        ]
      : [];
  return [
    rendered("storage", "Storage", partitioned ? shown : shown[0]),
    ...morePartitions,
    names.length === 0
      ? statement("subscriptions", "Subscriptions", "This topic has no subscription.")
      : rendered("subscriptions", "Subscriptions", names.slice(0, MAX_NAMED)),
    ...more,
  ];
}

/** The settings of a topic that are shown, each with its request. */
const SETTINGS = [
  ["retention", "retention"],
  ["timeToLive", "time-to-live"],
  ["backlogQuotas", "backlog-quota"],
  ["inactiveTopics", "inactive"],
] as const;

/** Without a policy the server answers with nothing, or with an object without a member. */
const isMade = (value: unknown): boolean => value !== null && !(isObject(value) && Object.keys(value).length === 0);

async function settingsOf(reader: Reader, topic: Topic, subscribed: boolean): Promise<ObjectSourcePart> {
  const [id, label] = ["settings", "Settings"];
  const safety = await readSafety(reader, topic, subscribed);
  if (safety === "not-allowed") throw new PulsarError("permission", NO_SETTINGS);
  if (safety === "not-known") return { id, label, unavailable: SETTINGS_NOT_KNOWN };
  const whole = withoutPartition(topic);
  const read = (before: "" | "global-") =>
    Promise.all(
      SETTINGS.map(async ([member, name]) => {
        return [member, await reader.read({ name: `${before}${name}`, topic: whole })] as const;
      }),
    );
  const [applied, everywhere] = await Promise.all([read(""), read("global-")]);
  const made = everywhere.filter(([, value]) => isMade(value));
  return rendered(id, label, {
    reading: READINGS[safety],
    ...Object.fromEntries(applied),
    ...(made.length === 0 ? {} : { globalPolicies: Object.fromEntries(made) }),
  });
}

/** The definition of a schema, which is most often JSON inside a text. */
function definitionOf(data: unknown): unknown {
  if (typeof data !== "string" || !data.startsWith("{") || scan(data).over !== undefined) return data;
  try {
    return parseExact(data);
  } catch {
    return data;
  }
}

async function schemaOf(reader: Reader, topic: Topic): Promise<ObjectSourcePart> {
  try {
    const schema = await reader.read({ name: "schema", topic: withoutPartition(topic) });
    const data = definitionOf(memberOf(schema, "data"));
    return rendered("schema", "Schema", { ...picked(schema, ["type", "version"]), data });
  } catch (error) {
    if (!isMissing(error, "schema")) throw error;
    return statement("schema", "Schema", error.message);
  }
}

/** The parts `work` reads, or why the user may not read them. */
async function partsOf(
  id: string,
  label: string,
  work: Promise<readonly ObjectSourcePart[]>,
): Promise<{ readonly parts: readonly ObjectSourcePart[]; readonly refusal?: unknown }> {
  try {
    return { parts: await work };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { parts: [{ id, label, unavailable: error.message }], refusal: error };
  }
}

export async function readSource(
  topics: Topics,
  reader: Reader,
  search: Search,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const topic = topicOf(path);
  if (kind === "scalable_topic") {
    await requireScalable(topics, reader, topic);
    return { path, kind, parts: [statement("messages", "Messages", SCALABLE)] };
  }
  const partitions = await countPartitions(reader, topic);
  const info = reader.read({ name: "internal-info", topic });
  const subscribed = async (): Promise<boolean> => {
    if (partitions === 0) return hasSubscriptions(await info);
    const parts = memberOf(await info, "partitions");
    return !isObject(parts) || Object.values(parts).some(hasSubscriptions);
  };
  const [storage, settings, schema] = await Promise.all([
    partsOf(
      "storage",
      "Storage",
      info.then((answer) => {
        if (partitions === 0) return storageOf([["", answer]], [], partitions);
        const parts = memberOf(answer, "partitions");
        // The number is the server's word, so no more of them are named than are shown.
        const names = Array.from(
          { length: Math.min(partitions, MAX_NAMED) },
          (_, at) => `persistent://${topicText(partitionOf(topic, at))}`,
        );
        const infos = names.map((name) => [name, memberOf(parts, name)] as const);
        const named = new Set(names);
        const others = Object.entries(isObject(parts) ? parts : {}).filter(([name]) => !named.has(name));
        return storageOf(infos, others, partitions);
      }),
    ),
    partsOf(
      "settings",
      "Settings",
      subscribed().then(async (has) => [await settingsOf(reader, topic, has)]),
    ),
    partsOf(
      "schema",
      "Schema",
      schemaOf(reader, topic).then((part) => [part]),
    ),
  ]);
  if ([storage, settings, schema].every(({ refusal }) => refusal !== undefined)) throw storage.refusal;
  const count = partitions === 0 ? [] : [statement("partitions", "Partitions", inPartitions(partitions))];
  const [first, ...rest] = [...count, ...storage.parts, ...settings.parts, ...schema.parts];
  // A definition and a subscription's name are texts inside the answer, which the search of the answer saw unread.
  if ([...storage.parts, ...schema.parts].some((part) => "text" in part && search.inText(part.text))) {
    throw new PulsarError("connection", HOLDS_SIGN_IN);
  }
  return { path, kind, parts: [first as ObjectSourcePart, ...rest] };
}
