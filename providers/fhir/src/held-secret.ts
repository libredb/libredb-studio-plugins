/**
 * Whether an answer of the server holds what the connection signs in with. A record may hold it, such as one that
 * describes the client itself, so an answer that does is not shown at all.
 */
import { secretForms } from "./server-text";

/** The shortest form an answer is searched for: ordinary records would hold a shorter one by chance. */
const MIN_SEARCHED = 16;

/** Whether `text` holds one of `secrets`, as it is, as an address writes it or in base64. */
export function holdsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => {
    // A part of a token alone is no secret: the first one is that of every token of the same server.
    const parts = new Set(secret.split("."));
    return secretForms([secret])
      .filter((form) => form.length >= MIN_SEARCHED && (form === secret || !parts.has(form)))
      .some((form) => text.includes(form) || text.includes(JSON.stringify(form).slice(1, -1)));
  });
}
