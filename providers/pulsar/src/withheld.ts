/**
 * The search for the connection's own sign-in in what the server answers. A token or a password a client once put into
 * a message or a name would otherwise reach whoever sees the result of a connection that signs in with it.
 */

/** The shortest secret searched for: an ordinary text holds a shorter one by chance. */
const MIN_SEARCHED = 16;

/** What stands in the place of an answer that holds it. */
export const HOLDS_SIGN_IN =
  "The server's answer repeats what this connection signs in with, so it is not shown. Sign in with another token or password.";

export interface Search {
  /** Whether `text` holds the sign-in, or, where it was `cut`, ends with the start of it. */
  inText(text: string, cut?: boolean): boolean;
  inBytes(bytes: Buffer): boolean;
  /** The most bytes one form of the sign-in takes. */
  readonly longest: number;
}

/** A secret as it is, as JSON writes it and as an address does. */
function formsOf(secret: string): readonly string[] {
  if (secret.length < MIN_SEARCHED) return [];
  const escaped = JSON.stringify(secret).slice(1, -1);
  const encoded = encodeURIComponent(secret);
  const lower = encoded.replaceAll(/%[0-9A-F]{2}/g, (byte) => byte.toLowerCase());
  return [secret, escaped, escaped.replaceAll("/", "\\/"), encoded, lower];
}

/** Whether `text` ends with the first characters of `form`, as many as are searched for. */
function endsInside(text: string, form: string): boolean {
  const start = form.slice(0, MIN_SEARCHED);
  const from = Math.max(0, text.length - form.length);
  for (let at = text.indexOf(start, from); at !== -1; at = text.indexOf(start, at + 1)) {
    if (form.startsWith(text.slice(at))) return true;
  }
  return false;
}

export function searchFor(secrets: readonly string[]): Search {
  const forms = [...new Set(secrets.flatMap(formsOf))];
  const inText = (text: string, cut = false): boolean =>
    forms.some((form) => text.includes(form) || (cut && endsInside(text, form)));
  return {
    inText,
    inBytes: (bytes) => forms.some((form) => bytes.includes(form)),
    longest: Math.max(0, ...forms.map(({ length }) => length)),
  };
}
