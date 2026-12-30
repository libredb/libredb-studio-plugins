/** Every pair of bytes read in each encoding, which has to come to the same text on Node.js and on Bun. */
import { createHash } from "node:crypto";
import { charsetOf, TEXT_ENCODINGS } from "../../src/charset";

export function digestOfPairs(): string {
  const pairs = Buffer.from(Array.from({ length: 65_536 }, (_, pair) => [pair >> 8, pair & 0xff]).flat());
  const texts = TEXT_ENCODINGS.map((name) => charsetOf(name).decode(pairs));
  return createHash("sha256").update(texts.join("|")).digest("hex");
}
