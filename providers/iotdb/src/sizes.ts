/** The sizes the server writes as text, such as "7.10 MB". */

/** The units as powers of 1,000, which is how the server writes them. */
const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];
const SIZE = /^(\d{1,4}(?:\.\d{1,3})?) ([KMGTP]?B)$/;

/** The bytes of a size, as near as its two digits tell, or undefined for another text, such as "Unknown". */
export function bytesOf(text: unknown): number | undefined {
  const [, number, unit] = (typeof text === "string" && SIZE.exec(text)) || [];
  return unit === undefined ? undefined : Math.round(Number(number) * 1_000 ** UNITS.indexOf(unit));
}
