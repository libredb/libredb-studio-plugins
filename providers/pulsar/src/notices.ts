/** What the user has to know of the rows of a result, counted while they are read and said once for all of them. */

/** Each case and how it is said; `more` stands behind the number where the user was told of some before. */
const NOTICES = Object.freeze({
  cut: (count, more) =>
    `${count} ${more}${count === "1" ? "value was" : "values were"} cut at 256 KiB; size is the whole.`,
  gone: () => "The server deleted messages of this topic while it was read.",
  unanswered: (count, more) =>
    `The server did not answer for ${count} ${more}${count === "1" ? "message, and it is" : "messages, and they are"} shown without ${count === "1" ? "its" : "their"} content.`,
  broken: (count, more) =>
    `${count} ${more}${count === "1" ? "batch" : "batches"} could not be read to ${count === "1" ? "its" : "their"} end, and the messages behind that place are not shown.`,
  "properties-cut": (count, more) =>
    `The properties of ${count} ${more}${count === "1" ? "message" : "messages"} are too long to be read and are left out.`,
  "key-cut": (count, more) =>
    `The key of ${count} ${more}${count === "1" ? "message" : "messages"} is longer than is read, 1,024 characters or 64 KiB in a batch, and is cut.`,
  spaces: () =>
    "A space in a key or in properties may stand for another character: the admin API sends those of a message outside a batch in Latin-1.",
  "page-ends-early": () =>
    "The result ends here because its messages are large: 64 MiB were read. To go on, run it again with from and the id of the last row.",
} satisfies Record<string, (count: string, more: string) => string>);

export type NoticeId = keyof typeof NOTICES;
/** How often each case came up. */
export type Tally = { [Id in NoticeId]?: number };

/** The cases that are said once, however often they came up. */
const SAID_ONCE: ReadonlySet<NoticeId> = new Set(["gone", "spaces", "page-ends-early"]);

export function count(tally: Tally, id: NoticeId, times = 1): void {
  tally[id] = (tally[id] ?? 0) + times;
}

export function addTo(sum: Tally, tally: Tally): void {
  for (const [id, times] of Object.entries(tally) as [NoticeId, number][]) count(sum, id, times);
}

/** The notices of `tally` beyond what was `told`. */
export function noticesOf(tally: Tally, told: Tally = {}): readonly string[] {
  return (Object.keys(NOTICES) as NoticeId[]).flatMap((id) => {
    const before = told[id] ?? 0;
    const fresh = (tally[id] ?? 0) - before;
    if (fresh === 0 || (before > 0 && SAID_ONCE.has(id))) return [];
    return [NOTICES[id](fresh.toLocaleString("en-US"), before > 0 ? "more " : "")];
  });
}
