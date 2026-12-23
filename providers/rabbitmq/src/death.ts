/**
 * Why a peeked message was dead-lettered: four cells read from its `x-death` header.
 *
 * The broker keeps one entry for each queue and reason a message died of, the last death first: measured on 4.2.9,
 * 4.3.6 and 4.4.1, an entry moves to the front when the message dies there again, its `count` grows and its `time`
 * stays that of the first time, so the instant is named for what it is.
 *
 * A publisher can write any `x-death` on a message that never died (the broker replaces it at the first death), so a
 * value of another type is null and fails no row. A reason this package does not know is shown as it was sent.
 */
import { type RenderTally, timestampText, wordCell } from "./render";

/** The columns of a death, in order. */
export const DEATH_FIELDS = ["death_reason", "death_queue", "death_count", "first_died_at"] as const;

type DeathCells = Record<(typeof DEATH_FIELDS)[number], string | number | null>;

const isWhole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function deathCells(headers: Readonly<Record<string, unknown>>, tally: RenderTally): DeathCells {
  const deaths = headers["x-death"];
  const last: unknown = Array.isArray(deaths) ? deaths[0] : undefined;
  const { reason, queue, count, time } = (typeof last === "object" && last !== null ? last : {}) as Record<
    string,
    unknown
  >;
  return {
    death_reason: typeof reason === "string" ? wordCell(reason, tally) : null,
    death_queue: typeof queue === "string" ? wordCell(queue, tally) : null,
    death_count: isWhole(count) ? count : null,
    first_died_at: isWhole(time) ? timestampText(BigInt(time), tally) : null,
  };
}
