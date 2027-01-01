/** The moment as a sentence and a cell write it, in UTC and to the second. */
export const isoSeconds = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** An HTTP date of the server as `isoSeconds` writes it, or its own text where it is none. */
export function isoOfDate(text: string): string {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? text : isoSeconds(ms);
}
