/** What a result says beside its entries: why it ended where it did, and what may be missing. */
import type { ConnectionOptions } from "./connection-options";
import type { Result } from "./messages";
import { CODES, quoted, serverSays } from "./refusals";
import type { Cut } from "./search";
import { listed } from "./shown";

type Options = Pick<ConnectionOptions, "secretForms">;

const counted = (count: number): string => count.toLocaleString("en-US");

const SIZE_LIMIT =
  "The server ends an answer here for this sign-in (size limit). There are more entries. Narrow the filter or the base.";
const TIME_LIMIT = "The server stopped at a time limit. Entries may be missing.";
const ADMIN_LIMIT =
  "The server stopped at a limit of its administrator. Entries may be missing. A filter on an indexed attribute reads less.";

const LIMITS: Readonly<Record<number, string>> = Object.freeze({
  [CODES.sizeLimitExceeded]: SIZE_LIMIT,
  [CODES.timeLimitExceeded]: TIME_LIMIT,
  [CODES.adminLimitExceeded]: ADMIN_LIMIT,
});

/** Why the server ended an answer before its last entry. */
function limitSentence(result: Result, options: Options): string {
  const { code } = result;
  const sentence = LIMITS[code] ?? `The server ended the answer with code ${code}. Entries may be missing.`;
  // The other two limits say all there is to say; an administrator has limits of many kinds.
  return code === CODES.timeLimitExceeded || code === CODES.sizeLimitExceeded
    ? sentence
    : `${sentence}${serverSays(result, options)}`;
}

export function cutSentence(cut: Cut, options: Options): string {
  return "bound" in cut ? cut.bound.message : limitSentence(cut.result, options);
}

export const atMostSentence = (most: number, more: "may" | "has"): string =>
  `The answer ends at -z ${counted(most)}; the server ${more === "has" ? "has" : "may have"} more.`;

export const ROWS_BOUND = "A result ends at 100,000 entries here. Narrow the filter or the base.";

/** The addresses a sentence names. */
const MAX_ADDRESSES = 3;

/**
 * The address of a part of the directory without what it may carry beside it: a user with a password in front of the
 * host, and what stands behind the name.
 */
function plainAddress(written: string, options: Options): string | undefined {
  const parts = /^(ldaps?):\/\/(?:[^/?#]*@)?([^/?#@]*)(?:\/([^?#]*))?/i.exec(written);
  if (parts === null) return undefined;
  const [, scheme = "", host = "", name = ""] = parts;
  let plain = name;
  try {
    plain = decodeURIComponent(name);
  } catch {
    // A name that is no escaped text stays as the server wrote it.
  }
  return quoted(`${scheme.toLowerCase()}://${host}${plain === "" ? "" : `/${plain}`}`, options, 300);
}

/**
 * The parts of an answer that stand at other addresses: how many, and where the first of them are. The address may be
 * one of the same server, as a domain controller names its configuration and the zones of its name service.
 */
export interface Elsewhere {
  readonly count: number;
  readonly addresses: readonly string[];
}

export const NOWHERE_ELSE: Elsewhere = Object.freeze({ count: 0, addresses: Object.freeze([]) });

/** `known` with `more`, the addresses of further parts. */
export function alsoElsewhere(known: Elsewhere, more: readonly (readonly string[])[], options: Options): Elsewhere {
  const addresses = new Set(known.addresses);
  for (const written of more) {
    // One more than a sentence names tells it that there are others.
    if (addresses.size > MAX_ADDRESSES) break;
    const plain = written.map((each) => plainAddress(each, options)).find((each) => each !== undefined);
    if (plain !== undefined) addresses.add(plain);
  }
  return { count: known.count + more.length, addresses: [...addresses] };
}

export function elsewhereSentence({ count, addresses }: Elsewhere): string {
  const one = count === 1;
  const others = addresses.length > MAX_ADDRESSES ? " and others" : "";
  const named = addresses.length === 0 ? "" : `: ${addresses.slice(0, MAX_ADDRESSES).join(", ")}${others}`;
  return `${counted(count)} part${one ? "" : "s"} of this answer ${one ? "is at another address" : "are at other addresses"}${named}. ${one ? "It was" : "They were"} not read.`;
}

export const NO_ENTRY = "No entry was found. A directory also answers so where this sign-in may not read the entries.";
export const NOT_THIS_ENTRY =
  "The server answered without this entry: it is not there, or this sign-in may not read it.";

export const unknownAttributes = (names: readonly string[]): string =>
  `The schema has no attribute ${listed(names)}. Check how it is written.`;
export const noParts = (names: readonly string[]): string =>
  `The schema has no rule for parts of a value of ${listed(names)}, so a filter with * may match nothing.`;
