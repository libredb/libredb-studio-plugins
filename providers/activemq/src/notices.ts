/** What a result says beside its rows. */
import { counted } from "./bounds";

/** `count` with the word behind it, in its form for one or for several. */
const many = (count: number, one: string, several: string): string =>
  `${counted(count)} ${count === 1 ? one : several}`;

/** More messages than are shown, where nothing picks among them. `more` is what shows the others. */
export const moreMessages = (shown: number, all: number, more: string): string =>
  `The first ${shown === 1 ? "" : `${counted(shown)} `}of ${counted(all)} messages ${shown === 1 ? "is" : "are"} shown. ${more}`;

export const moreMatch = (shown: number): string =>
  shown === 1
    ? "The first message that matches is shown, and more match."
    : `The first ${counted(shown)} messages that match are shown, and more match.`;

export const raiseLimit = (most: number): string => `Raise limit to see more, up to ${counted(most)}.`;
export const NO_MORE_ON_CLASSIC = "ActiveMQ Classic shows a browser no more; pick messages with where.";

/** A filter of Classic looks at the head of a queue alone: `bound` messages, where the broker tells how many. */
export const headOnly = (bound: number | undefined, all: number): string =>
  bound === undefined
    ? `ActiveMQ Classic looks at the first messages of a queue alone, 400 unless its policy says otherwise, and this queue holds ${counted(all)}.`
    : `ActiveMQ Classic looked at the first ${counted(bound)} of ${counted(all)} messages alone. One further behind is not found.`;

export const headShort = (shown: number, all: number): string =>
  `The queue counts ${many(all, "message", "messages")} and the broker showed ${counted(shown)} of them.`;

/** Messages a browse of Artemis leaves out. */
export function away(delivering: number, scheduled: number): string {
  const out = `${many(delivering, "message is", "messages are")} out for delivery`;
  const later = `${counted(scheduled)} ${scheduled === 1 ? "is" : "are"} scheduled for later`;
  if (scheduled === 0) return `${out}; Artemis does not show ${delivering === 1 ? "it" : "them"}.`;
  if (delivering === 0) {
    return `${many(scheduled, "message is", "messages are")} scheduled for later; Artemis does not show ${scheduled === 1 ? "it" : "them"}.`;
  }
  return `${out} and ${later}; Artemis does not show them.`;
}

export const expired = (count: number): string =>
  `While this ran, the broker took ${many(count, "message", "messages")} out of the queue, since ${count === 1 ? "its" : "their"} time was over. A browse makes it look.`;

export const textCut = (count: number): string =>
  `Artemis shows at most 256 characters of a text, unless management-message-attribute-size-limit says otherwise. ${many(count, "text here ends", "texts here end")} with the number of characters that are missing.`;

/** Bodies of bytes that are as long as Artemis shows one, which does not tell whether they go on. */
export const bytesFull = (count: number): string =>
  `Artemis shows at most 256 bytes of a body that is no text, unless management-message-attribute-size-limit says otherwise. ${many(count, "body here is", "bodies here are")} that long and may go on.`;

export const large = (count: number): string =>
  `${many(count, "message is", "messages are")} large, and Artemis does not show ${count === 1 ? "its" : "their"} body.`;

export const bytesCut = (count: number): string =>
  `${many(count, "byte message is", "byte messages are")} shown by ${count === 1 ? "its" : "their"} first bytes alone; message <queue> <id> shows up to 255.`;
export const MESSAGE_BYTES_CUT = "This byte message is shown by its first bytes alone.";

/** The messages at `positions` came as no text. */
export function unreadable(positions: readonly number[]): string {
  const shown = positions.slice(0, 10).map(counted);
  const rest = positions.length - shown.length;
  const last = rest > 0 ? `${counted(rest)} more` : (shown.pop() as string);
  const names = shown.length === 0 ? last : `${shown.join(", ")} and ${last}`;
  return positions.length === 1
    ? `The broker did not write message ${names}, one of whose properties is not a number, so its position alone is shown.`
    : `The broker did not write messages ${names}, one of whose properties is not a number, so their positions alone are shown.`;
}
export const onlyFirst = (count: number): string => `The first ${counted(count)} are shown.`;

export const listCut = (shown: number, all: number, what: string): string =>
  `The first ${counted(shown)} of ${counted(all)} ${what} are shown.`;

export const hiddenTopics = (count: number): string =>
  `${many(count, "topic", "topics")} of the broker's own advisories ${count === 1 ? "is" : "are"} left out.`;
