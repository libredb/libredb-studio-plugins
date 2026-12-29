/**
 * The forms of the connection's secrets that no text of a server may carry past the package: what was pasted, and each
 * token that was made of it. A token lives an hour, so the last few are kept and older ones are let go.
 */
import { secretForms, serverText } from "./server-text";

const KEPT = 4;

export interface Secrets {
  /** Withholds `secret` too, made while the connection is open. */
  add(secret: string): void;
  /** `text` as a sentence may hold it: itself, or a fixed sentence where it holds a secret or is too long to read. */
  clean(text: string): string;
}

export function createSecrets(own: readonly string[]): Secrets {
  const fixed = secretForms(own);
  let made: readonly (readonly string[])[] = [];
  return {
    add(secret) {
      made = [...made, secretForms([secret])].slice(-KEPT);
    },
    clean: (text) => serverText(text, [...fixed, ...made.flat()]),
  };
}
