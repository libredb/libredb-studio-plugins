/** What a result says beside its rows. */

/** The most requests and the most milliseconds of one run: Studio ends a call soon after. */
export const MAX_REQUESTS = 100;
export const RUN_MS = 50_000;

/** What reads the rest of what one run does not get through. */
export const WAY_ON = {
  entities: "Compare PartitionKey in filter: the service then reads that part alone.",
  blobs: "Name a longer prefix.",
} as const;

export const STOPPED = {
  requests: `The run stopped after ${MAX_REQUESTS} requests, before the end.`,
  time: `The run stopped after ${RUN_MS / 1_000} seconds, before the end.`,
  again: "The server answered the same place twice, so the read was stopped.",
} as const;

export const NO_ENTITY =
  "No entity matches. A value of another type than the property has matches nothing: 7L is a whole number of 64 bits, '7' a text.";

export const KEY_RANGE =
  "This SAS is for a range of keys alone (spk, srk, epk, erk), so entities outside it are not shown.";

export const LEFT_IN_PLACE =
  "A peek shows the next messages and leaves them where they are. Hidden ones are not shown.";
export const MAY_BE_MORE = "There may be more: a queue shows at most 32 at once.";
