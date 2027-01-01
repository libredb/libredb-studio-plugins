/**
 * Whether an answer of the server holds the key the connection signs in with. A document may hold it, and so may the
 * answer of something else that listens on the port, so an answer that does is not shown at all.
 *
 * It is looked for as it is, as an address writes it and in base64, in the text as it came and in the text without the
 * escapes of JSON. Those of a text inside a text inside an answer are gone with them, however often it was packed.
 */

/** The shortest key an answer is searched for: ordinary documents would hold a shorter one by chance. */
const MIN_SEARCHED = 16;
/** How often an escape may hide a further one. */
const MAX_PACKED = 8;

const withoutPadding = (text: string): string => text.replace(/=+$/, "");

/** The base64 of `key` behind `before` bytes of something else, without the characters those bytes reach into. */
function base64Behind(key: string, before: 0 | 1 | 2): string {
  const bytes = Buffer.concat([Buffer.alloc(before), Buffer.from(key, "utf8")]);
  // The last character before the padding holds bits of what would follow.
  const whole = Math.floor((bytes.length * 8) / 6);
  return withoutPadding(bytes.toString("base64")).slice([0, 2, 3][before], whole);
}

/** Each way the key may stand in an answer. */
function formsOf(key: string): readonly string[] {
  const encoded = encodeURIComponent(key);
  const lower = encoded.replaceAll(/%[0-9A-F]{2}/g, (byte) => byte.toLowerCase());
  const base64 = ([0, 1, 2] as const).map((before) => base64Behind(key, before));
  const inAddress = base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_"));
  return [...new Set([key, encoded, lower, ...base64, ...inAddress])];
}

/** `text` without an escape of JSON: each character written by its number as itself, and no backslash left. */
function withoutEscapes(text: string): string {
  let current = text;
  for (let packed = 0; packed < MAX_PACKED; packed += 1) {
    // A run of backslashes is made one first, so each pattern reads the text once, whatever it holds.
    const next = current
      .replaceAll(/\\{2,}/g, "\\")
      .replaceAll(/\\u([0-9a-fA-F]{4})/g, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (next === current) break;
    current = next;
  }
  return current.replaceAll("\\", "");
}

/** What tells whether a text holds `key`, which is never for a key an ordinary text may hold by chance. */
export function searchFor(key: string): (text: string) => boolean {
  if (key.length < MIN_SEARCHED) return () => false;
  const forms = formsOf(key);
  const bare = [...new Set(forms.map((form) => form.replaceAll("\\", "")))];
  return (text) =>
    forms.some((form) => text.includes(form)) ||
    (text.includes("\\") && ((plain) => bare.some((form) => plain.includes(form)))(withoutEscapes(text)));
}
