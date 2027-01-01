/**
 * Whether an answer repeats a secret of the connection: a token, a client secret, a key. Such an answer is refused as a
 * whole, since it may stand in any member of it.
 *
 * The text is looked at part by part. One that JSON wrote with escapes is read with them undone, and a copy of the whole
 * would double what an answer takes.
 */

/** The shortest secret searched for: ordinary answers would hold a shorter one by chance. */
const MIN_SEARCHED = 16;
const PART = 65_536;
/** An escape takes six characters for one. */
const LONGEST_ESCAPE = 6;
const ESCAPE = /\\(?:u00([0-7][0-9A-Fa-f])|([/\\"]))/g;

const unescaped = (text: string): string =>
  text.replace(ESCAPE, (_all, code: string | undefined, sign: string) =>
    code === undefined ? sign : String.fromCharCode(Number.parseInt(code, 16)),
  );

export function holdsSecret(text: string, secretForms: readonly string[]): boolean {
  const forms = secretForms.filter((form) => form.length >= MIN_SEARCHED);
  if (forms.length === 0) return false;
  if (forms.some((form) => text.includes(form))) return true;
  const overlap = LONGEST_ESCAPE * Math.max(...forms.map((form) => form.length));
  for (let at = text.indexOf("\\"); at !== -1; at = text.indexOf("\\", at + PART)) {
    // A secret may begin before its first escape.
    const part = unescaped(text.slice(Math.max(0, at - overlap), at + PART + overlap));
    if (forms.some((form) => part.includes(form))) return true;
  }
  return false;
}
