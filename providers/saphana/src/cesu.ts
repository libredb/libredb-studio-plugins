/**
 * Text as SAP HANA sends and takes it, CESU-8: UTF-8, but for a character over U+FFFF, which is its two surrogate
 * halves in three bytes each. The server refuses UTF-8's own four bytes for such a character.
 */

/** The bytes of a surrogate half start with this one, and so do the characters from U+D000 to U+D7FF. */
const HALF_LEAD = 0xed;
const SURROGATES = /[\ud800-\udfff]/;
const REPLACEMENT = [0xef, 0xbf, 0xbd];

export function toCesu(text: string): Buffer {
  if (!SURROGATES.test(text)) return Buffer.from(text, "utf8");
  const bytes = Buffer.allocUnsafe(text.length * 3);
  let at = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) bytes[at++] = unit;
    else if (unit < 0x800) {
      bytes[at++] = 0xc0 | (unit >> 6);
      bytes[at++] = 0x80 | (unit & 0x3f);
    } else {
      bytes[at++] = 0xe0 | (unit >> 12);
      bytes[at++] = 0x80 | ((unit >> 6) & 0x3f);
      bytes[at++] = 0x80 | (unit & 0x3f);
    }
  }
  return bytes.subarray(0, at);
}

/** The surrogate half at `at`, or undefined where none stands there. */
function halfAt(bytes: Buffer, at: number): number | undefined {
  const [lead, second = 0, third = 0] = [bytes[at], bytes[at + 1], bytes[at + 2]];
  if (lead !== HALF_LEAD || (second & 0xe0) !== 0xa0 || (third & 0xc0) !== 0x80) return undefined;
  return 0xd000 | ((second & 0x3f) << 6) | (third & 0x3f);
}

/** The text of `bytes`. What is no CESU-8 becomes U+FFFD, so one broken value never fails a result. */
export function fromCesu(bytes: Buffer): string {
  let from = bytes.indexOf(HALF_LEAD);
  while (from !== -1 && halfAt(bytes, from) === undefined) from = bytes.indexOf(HALF_LEAD, from + 1);
  if (from === -1) return bytes.toString("utf8");
  // Rewritten as UTF-8, which is never longer, and decoded once.
  const plain = Buffer.allocUnsafe(bytes.length);
  let to = bytes.copy(plain, 0, 0, from);
  while (from < bytes.length) {
    const high = halfAt(bytes, from);
    if (high === undefined) {
      plain[to++] = bytes[from++] as number;
      continue;
    }
    const low = high < 0xdc00 ? halfAt(bytes, from + 3) : undefined;
    if (low === undefined || low < 0xdc00) {
      for (const byte of REPLACEMENT) plain[to++] = byte;
      from += 3;
      continue;
    }
    const point = 0x10000 + ((high & 0x3ff) << 10) + (low & 0x3ff);
    plain[to++] = 0xf0 | (point >> 18);
    plain[to++] = 0x80 | ((point >> 12) & 0x3f);
    plain[to++] = 0x80 | ((point >> 6) & 0x3f);
    plain[to++] = 0x80 | (point & 0x3f);
    from += 6;
  }
  return plain.toString("utf8", 0, to);
}
