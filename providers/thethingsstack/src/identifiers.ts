/**
 * The form of an application, device and gateway id, from The Things Stack's API definitions: 3 to 36 lower-case
 * letters and digits with single hyphens between them. An id is checked before it reaches a request path, so a path
 * never holds a character that would change where the request goes.
 */
const MAX_LENGTH = 36;
const FORM = /^[a-z0-9](?:-?[a-z0-9]){2,}$/i;

/** What a refusal says of the form. */
export const IDENTIFIER_FORM =
  "3 to 36 letters and digits, with single hyphens between them, such as app1 or soil-probe-7";

/** The id in the lower case the server keeps it in, or undefined for a text that is no id. */
export function readIdentifier(text: string): string | undefined {
  return text.length <= MAX_LENGTH && FORM.test(text) ? text.toLowerCase() : undefined;
}
