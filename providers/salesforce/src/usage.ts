/**
 * How many of its API calls the org used in the last 24 hours, as nearly every answer's `Sforce-Limit-Info` states it.
 * The count is the whole org's. The header may count one app too, under the app's name; that part is not read.
 */

export interface Usage {
  readonly used: number;
  readonly allowed: number;
}

const API_USAGE = /(?:^|[;,\s])api-usage=(\d{1,12})\/(\d{1,12})(?![\d/])/;

export function usageOf(header: string | null): Usage | undefined {
  const found = header === null ? null : API_USAGE.exec(header);
  if (found === null) return undefined;
  const [used, allowed] = [Number(found[1]), Number(found[2])];
  return allowed === 0 ? undefined : { used, allowed };
}

/** Whether the org is near its limit, so that a run says so and Test Connection cautions. */
export const isHigh = ({ used, allowed }: Usage): boolean => used >= allowed * 0.8;

/** Whether so little is left that columns nobody asked for are not read. */
export const isScarce = ({ used, allowed }: Usage): boolean => used > allowed * 0.9;

const counted = (count: number): string => count.toLocaleString("en-US");

/** What a run says from there on. */
export const usageSentence = ({ used, allowed }: Usage): string =>
  `The org has used ${counted(used)} of its ${counted(allowed)} API calls of the last 24 hours. Studio's reads count too.`;
