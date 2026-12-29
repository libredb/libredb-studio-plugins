/**
 * Whether a topic may be opened. Every way to a message makes a broker open the topic where no client uses it, and by
 * its settings the server may then delete messages, subscriptions or the topic itself. So the settings are asked for
 * first, with requests that open nothing, and a topic is opened where they keep everything or where the user wrote in
 * the request that it may be.
 *
 * The answer is an `Opening`, which this module alone can make and which the client asks for with every request that
 * opens a topic. It stands for one topic and one reader, so for one run: a page that goes on asks for the settings
 * again, which may be others by then.
 */
import { figureOf, isObject, memberOf } from "./answer";
import type { Reader } from "./client";
import { isMissing, isPermissionRefusal, PulsarError } from "./errors";
import { type Topic, topicText, withoutPartition } from "./names";

const PROVES = Symbol("opening");

/** The proof that a topic may be opened. */
export interface Opening {
  readonly [PROVES]: true;
}

const MADE = new WeakMap<Opening, { readonly reader: Reader; readonly topic: string }>();

function openingOf(reader: Reader, topic: Topic): Opening {
  const opening: Opening = Object.freeze({ [PROVES]: true as const });
  MADE.set(opening, { reader, topic: topicText(topic) });
  return opening;
}

/** Whether `opening` was made for this topic and this reader. */
export function mayOpen(opening: Opening, reader: Reader, topic: Topic): boolean {
  const made = MADE.get(opening);
  return made !== undefined && made.reader === reader && made.topic === topicText(topic);
}

/**
 * What the settings of a topic let the server do once it is open. `keeps-but-default` is `keeps` where the broker's
 * default for the expiry of subscriptions applies and was not told.
 */
export type Safety = Keeps | "may-delete" | "not-allowed" | "not-known";
type Keeps = "keeps" | "keeps-but-default";

const OF_SUBSCRIPTIONS = ["time-to-live", "global-time-to-live", "backlog-quota", "global-backlog-quota"] as const;

const isNone = (value: unknown): boolean => value === null || figureOf(value) === 0;

/** Whether no quota of `value` moves a subscription to make room. An answer that is no map of quotas proves nothing. */
const evictsNothing = (value: unknown): boolean =>
  value === null ||
  (isObject(value) &&
    Object.values(value).every((quota) => {
      const policy = memberOf(quota, "policy");
      return policy === "producer_request_hold" || policy === "producer_exception";
    }));

function keepsAll(retention: unknown): boolean {
  return (
    figureOf(memberOf(retention, "retentionTimeInMinutes")) === -1 &&
    figureOf(memberOf(retention, "retentionSizeInMB")) === -1
  );
}

/** What `work` finds, or why the settings cannot be known. */
async function known(work: () => Promise<Safety>): Promise<Safety> {
  try {
    return await work();
  } catch (error) {
    if (isPermissionRefusal(error)) return "not-allowed";
    // A topic whose name ends like a partition's, and which is none, has no other to ask for, or one that has none.
    if ((["topic", "namespace", "settings"] as const).some((what) => isMissing(error, what))) return "not-known";
    throw error;
  }
}

/** What applies where a namespace states no expiry of subscriptions. Only a superuser may ask a broker for it. */
async function defaultExpiry(reader: Reader): Promise<unknown> {
  try {
    return await reader.read({ name: "broker-settings" });
  } catch (error) {
    if (isPermissionRefusal(error) || isMissing(error, "route")) return "not-told";
    throw error;
  }
}

/**
 * What the settings of `topic` say. A partition's are those of the topic it belongs to, which the server answers for
 * that one alone. `hasSubscriptions` tells whether there are any for the settings that only touch them.
 *
 * A topic can have a policy of its own and a global one, and the server's answer for the setting that applies leaves
 * the global one out. Which of the two is in force is not told, so both have to keep everything.
 */
export function readSafety(reader: Reader, topic: Topic, hasSubscriptions: boolean): Promise<Safety> {
  const whole = withoutPartition(topic);
  const { tenant, namespace } = topic;
  return known(async () => {
    if (!keepsAll(await reader.read({ name: "retention", topic: whole }))) return "may-delete";
    const everywhere = await reader.read({ name: "global-retention", topic: whole });
    if (everywhere !== null && !keepsAll(everywhere)) return "may-delete";
    if (!hasSubscriptions) return "keeps";
    const [expiry, timeToLive, globalTimeToLive, quotas, globalQuotas] = await Promise.all([
      reader.read({ name: "subscription-expiry", tenant, namespace }),
      ...OF_SUBSCRIPTIONS.map((name) => reader.read({ name, topic: whole })),
    ]);
    const keeps = [expiry, timeToLive, globalTimeToLive].every(isNone) && [quotas, globalQuotas].every(evictsNothing);
    if (!keeps) return "may-delete";
    if (expiry !== null) return "keeps";
    const ofBroker = await defaultExpiry(reader);
    if (ofBroker === "not-told") return "keeps-but-default";
    return ofBroker === 0 ? "keeps" : "may-delete";
  });
}

/** Whether the metadata of a topic that is not partitioned names a subscription. */
export function hasSubscriptions(info: unknown): boolean {
  const cursors = memberOf(info, "cursors");
  return !isObject(cursors) || Object.keys(cursors).length > 0;
}

const OPENS = "Reading makes the server open this topic if no client uses it";
const MAY_DELETE = `${OPENS}, and by its settings the server may then delete messages, subscriptions or the topic. Nothing was read.`;
const NOT_ALLOWED = `${OPENS}. This user may not read the topic's settings, which a tenant administrator may, so it is not known whether the server would then delete something. Nothing was read.`;
const NOT_KNOWN = `${OPENS}. The topic's settings cannot be read, so it is not known whether the server would then delete something. Nothing was read.`;
const ADD_MAY_OPEN = 'To read it all the same, add "mayOpen": true.';
const READ_ONLY = "A read-only connection reads only topics whose settings keep everything.";
export const NO_MAY_OPEN =
  "A read-only connection takes no mayOpen, since opening a topic may delete messages. Nothing was sent.";

const REFUSALS: Readonly<Record<Exclude<Safety, Keeps>, string>> = {
  "may-delete": MAY_DELETE,
  "not-allowed": NOT_ALLOWED,
  "not-known": NOT_KNOWN,
};

/** What the user and the connection allow. */
export interface OpeningPolicy {
  /** The user wrote `"mayOpen": true` in the request. */
  readonly mayOpen: boolean;
  readonly readOnly: boolean;
}

/**
 * The proof that `topic` may be opened, with nothing sent before that opens it.
 *
 * @throws {PulsarError} Where its settings let something go or cannot be known, and the user did not say to open it.
 */
export async function openingFor(reader: Reader, topic: Topic, policy: OpeningPolicy): Promise<Opening> {
  if (policy.mayOpen) {
    if (policy.readOnly) throw new PulsarError("refused-before-send", NO_MAY_OPEN);
    return openingOf(reader, topic);
  }
  const info = await reader.read({ name: "internal-info", topic });
  const safety = await readSafety(reader, topic, hasSubscriptions(info));
  if (safety === "keeps" || safety === "keeps-but-default") return openingOf(reader, topic);
  throw new PulsarError("query", `${REFUSALS[safety]} ${policy.readOnly ? READ_ONLY : ADD_MAY_OPEN}`);
}
