/**
 * What a session holds of the org's objects: their list and the descriptions that were read. Each request is one of
 * the calls the whole org shares, so nothing is asked for that is held, and what nobody opened is described for a
 * bounded number of objects alone, up to 25 in one composite.
 *
 * After 15 minutes the list is asked for again with its date. Where Salesforce answers that nothing changed, which it
 * says of permissions and labels too, the list and the descriptions stand for as long again; a new list lets go of all
 * descriptions. A description that was read later stands for 15 minutes from then.
 *
 * A composite is documented as one call. Where the org's own count says otherwise, none is sent any more.
 */
import { jsonListReader } from "@libredb/provider-sdk/net";
import { requireReadable } from "./answer";
import { type Answer, type AnswerInParts, objectIn, Unchanged } from "./client";
import { type Description, descriptionOf } from "./description";
import { SalesforceError } from "./errors";
import { type Json, type Kind, type ListedObject, listOf } from "./object-list";
import { type ApiRequest, COMPOSITE_PARTS } from "./operations";
import { sharedValue } from "./refresh";
import { notSalesforce } from "./refusals";
import { TransportFailure } from "./transport-failures";
import { isScarce, type Usage } from "./usage";

const MIB = 1_048_576;
const FRESH_MS = 15 * 60_000;
const LIST_TIMEOUT_MS = 60_000;
/** A server's clock and the moment it read the list may lie this far apart. */
const DATE_MARGIN_MS = 60_000;
const MAX_HELD = 600;
const MAX_HELD_BYTES = 16 * MIB;
const MAX_ONE_BYTES = 8 * MIB;
const MAX_COMPOSITE_BYTES = 64 * MIB;
/** How many objects of each kind are described for the editor's completion, before anybody opened one. */
export const DESCRIBED: Readonly<Record<Kind, number>> = { standard: 75, custom: 100, setting: 25, related: 0 };

/** Sends within the time and the signal of one call. */
export interface CallSends {
  readonly send: (request: ApiRequest) => Promise<Answer>;
  readonly sendInParts: (request: ApiRequest) => Promise<AnswerInParts>;
  readonly signal: AbortSignal;
}

export interface DescribedKind {
  /** Each object that is described, in the order of the list. */
  readonly described: readonly (readonly [name: string, Description])[];
  /** Why objects are missing, where any is. */
  readonly reason?: string;
}

export interface Describes {
  /** Every object of the org a query can read. */
  list(signal: AbortSignal): Promise<readonly ListedObject[]>;
  one(name: string, sends: CallSends): Promise<Description>;
  /** The objects of `kind` that are held, and more up to the kind's number or `limit`. */
  many(kind: Kind, limit: number | undefined, sends: CallSends): Promise<DescribedKind>;
  close(): void;
}

export interface DescribesInput {
  /** Asks for the list within its own time, since callers share it. */
  readonly askList: (request: ApiRequest, bounds: { signal: AbortSignal; deadline: number }) => Promise<Answer>;
  /** What the last answer said of the org's calls. */
  readonly usage: () => Usage | undefined;
  readonly now?: () => number;
}

interface HeldList {
  readonly objects: readonly ListedObject[];
  /** What the next request for it is dated with. */
  readonly since: string | undefined;
}

type Shortfall = "number" | "counted" | "scarce" | "large" | "refused";

const SCARCE =
  "Columns are not read while the org has used more than 90% of its API calls. Opening an object reads its own.";
const COUNTED =
  "This org seems to count each description as an API call of its own, so no more are read ahead. Opening an object reads its own.";
const LARGE = "Descriptions larger than this package reads at once were left out. Opening an object reads its own.";

/** The date to ask with: the list's own, or the answer's, moved back by what clocks may differ. */
function sinceOf({ lastModified, date }: Answer): string | undefined {
  if (lastModified !== null) return Number.isNaN(Date.parse(lastModified)) ? undefined : lastModified;
  const answered = date === null ? Number.NaN : Date.parse(date);
  return Number.isNaN(answered) ? undefined : new Date(answered - DATE_MARGIN_MS).toUTCString();
}

/** The descriptions of one composite, by the names that were asked for, and whether one was too large to be read. */
async function compositeOf(
  answer: AnswerInParts,
  names: readonly string[],
): Promise<{ found: ReadonlyMap<string, Description>; isLarge: boolean }> {
  const found = new Map<string, Description>();
  const answered = new Set<string>();
  const reader = jsonListReader("compositeResponse", (text) => {
    requireReadable(text);
    return JSON.parse(text);
  });
  let bytes = 0;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- the parts of one answer come one after another.
      const part = await answer.read();
      if (part === null) break;
      bytes += part.length;
      for (const each of reader.take(part) as readonly Json[]) {
        const at = /^r(\d{1,2})$/.exec(String(each?.referenceId))?.[1];
        const name = at === undefined ? undefined : names[Number(at)];
        // The reference alone says which object an answer is for, whatever place it stands at.
        if (name === undefined || answered.has(name)) throw notSalesforce();
        answered.add(name);
        if (each.httpStatusCode === 200) found.set(name, descriptionOf(requireObject(each.body)));
      }
      if (reader.unfinished > MAX_ONE_BYTES || bytes > MAX_COMPOSITE_BYTES) return { found, isLarge: true };
    }
    if (reader.head() === null || reader.end() === null) throw notSalesforce();
    return { found, isLarge: false };
  } catch (error) {
    throw error instanceof SyntaxError ? notSalesforce() : error;
  } finally {
    answer.close();
  }
}

function requireObject(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw notSalesforce();
  return value as Json;
}

export function createDescribes({ askList, usage, now = Date.now }: DescribesInput): Describes {
  /** Oldest first. */
  const held = new Map<string, { readonly description: Description; readonly bytes: number; readonly read: number }>();
  let heldBytes = 0;
  /** When the list was read or was said to be unchanged, which covers the descriptions too. */
  let confirmed = Number.NEGATIVE_INFINITY;
  let last: HeldList | undefined;
  /** Whether a composite raised the org's count by its parts. */
  let countsEach = false;
  /** The composites that are out, for the next ones to wait for: the count is compared from one to the next. */
  let turn: Promise<unknown> = Promise.resolve();

  const letGo = (name: string): void => {
    heldBytes -= held.get(name)?.bytes ?? 0;
    held.delete(name);
  };
  const hold = (name: string, description: Description, read: number): void => {
    letGo(name);
    const bytes = 2 * JSON.stringify(description).length;
    held.set(name, { description, bytes, read });
    heldBytes += bytes;
    for (const oldest of held.keys()) {
      if (held.size <= MAX_HELD && heldBytes <= MAX_HELD_BYTES) break;
      letGo(oldest);
    }
  };

  const shared = sharedValue<HeldList>(async (signal) => {
    const since = last?.since;
    const asked = now();
    try {
      const answer = await askList(
        { operation: "objects", ...(since === undefined ? {} : { since }) },
        { signal, deadline: Date.now() + LIST_TIMEOUT_MS },
      );
      last = { objects: listOf(answer.text), since: sinceOf(answer) };
      for (const name of held.keys()) letGo(name);
    } catch (error) {
      if (!(error instanceof Unchanged) || last === undefined) throw error;
    }
    confirmed = asked;
    return last;
  }, LIST_TIMEOUT_MS);

  /** Whether what was read at `read`, or said to be unchanged since, still stands. */
  const isFresh = (read = confirmed): boolean => now() - Math.max(read, confirmed) < FRESH_MS;

  const list = async (signal: AbortSignal): Promise<readonly ListedObject[]> => {
    if (last !== undefined && !isFresh()) shared.drop(last);
    try {
      return (await shared.get(signal)).objects;
    } catch (error) {
      if (!(error instanceof TransportFailure)) throw error;
      if (error.failureKind === "timeout") {
        throw new SalesforceError("timeout", "Salesforce did not list its objects in time.");
      }
      throw new SalesforceError("cancelled", "The request was cancelled.");
    }
  };

  /** Reads descriptions of `names` into `found`, and says why it stopped short, where it did. */
  async function readAhead(
    names: readonly string[],
    found: Map<string, Description>,
    { sendInParts }: CallSends,
  ): Promise<Shortfall | undefined> {
    let shortfall: Shortfall | undefined;
    for (let at = 0; at < names.length; at += COMPOSITE_PARTS) {
      const before = usage();
      const read = now();
      if (countsEach) return "counted";
      if (before !== undefined && isScarce(before)) return "scarce";
      const asked = names.slice(at, at + COMPOSITE_PARTS);
      // oxlint-disable-next-line no-await-in-loop -- one after another, so that the count can be compared between them.
      const answer = await sendInParts({ operation: "describeMany", names: asked });
      const after = answer.usage;
      // The count is the whole org's, so another client's calls may look the same: then too no more is spent.
      if (asked.length > 1 && before !== undefined && after !== undefined && after.used - before.used >= asked.length) {
        countsEach = true;
      }
      // oxlint-disable-next-line no-await-in-loop -- the same.
      const composite = await compositeOf(answer, asked);
      for (const [name, description] of composite.found) {
        found.set(name, description);
        hold(name, description, read);
      }
      if (composite.isLarge) shortfall = "large";
      else if (composite.found.size < asked.length) shortfall ??= "refused";
    }
    return shortfall;
  }

  return {
    list,
    async one(name, { send }) {
      const known = held.get(name);
      if (known !== undefined && isFresh(known.read)) return known.description;
      const read = now();
      const { text } = await send({ operation: "describe", name });
      const description = descriptionOf(objectIn(text));
      hold(name, description, read);
      return description;
    },
    many(kind, limit, sends) {
      const work = async (): Promise<DescribedKind> => {
        const objects = (await list(sends.signal)).filter((each) => each.kind === kind);
        const found = new Map<string, Description>();
        for (const { name } of objects) {
          const known = held.get(name)?.description;
          if (known !== undefined && found.size < (limit ?? MAX_HELD)) found.set(name, known);
        }
        const most = Math.max(0, Math.min(limit ?? DESCRIBED[kind], DESCRIBED[kind]) - found.size);
        const missing = objects.filter(({ name }) => !found.has(name));
        const names = [...missing.filter(({ isUsed }) => isUsed), ...missing.filter(({ isUsed }) => !isUsed)]
          .slice(0, most)
          .map(({ name }) => name);
        const shortfall = (await readAhead(names, found, sends)) ?? "number";
        const described = objects.flatMap(({ name }) => {
          const description = found.get(name);
          return description === undefined ? [] : [[name, description] as const];
        });
        if (described.length === objects.length) return { described };
        const counts = `${described.length.toLocaleString("en-US")} of ${objects.length.toLocaleString("en-US")} objects`;
        const reasons: Readonly<Record<Shortfall, string>> = {
          number: `Columns were read for ${counts}, to spare the org's API calls. Opening an object reads its own.`,
          refused: `Columns were read for ${counts}. Salesforce did not describe the others.`,
          counted: COUNTED,
          scarce: SCARCE,
          large: LARGE,
        };
        const isBounded = shortfall === "refused" && names.length < missing.length;
        return { described, reason: reasons[isBounded ? "number" : shortfall] };
      };
      const mine = turn.then(work);
      turn = mine.catch(() => undefined);
      return mine;
    },
    close: () => shared.close(),
  };
}
