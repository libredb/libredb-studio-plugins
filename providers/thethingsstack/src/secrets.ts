/**
 * The drop of key material from a server's answer. No field mask of the package asks for a key (routes.ts), and a key
 * with narrow rights would not be given one; but a wide key, a later release or another server behind the address may
 * answer more than was asked, so every member that can hold a key, a secret or its label is taken out by name at any
 * depth, inside the client, before any other module sees the answer.
 *
 * The names are those of The Things Stack's API definitions, release 3.37.0, compared without case, `_` and `-`, so
 * the JSON spelling of either form is caught. An attribute a user named `key` or `token` is dropped with them.
 */
const DROPPED: ReadonlySet<string> = new Set([
  // A device's root keys, and what claims or provisions one.
  "rootkeys",
  "rootkeyid",
  "appkey",
  "nwkkey",
  "provisioningdata",
  "claimauthenticationcode",
  // Its session keys, and the sessions and join answers that hold them.
  "keys",
  "sessionkeys",
  "sessionkeyid",
  "fnwksintkey",
  "snwksintkey",
  "nwksenckey",
  "appskey",
  "pendingsession",
  "pendingsessionkeyid",
  "queuedjoinaccept",
  // A key's envelope, and the labels of the keys that wrap one.
  "key",
  "encryptedkey",
  "keklabel",
  "networkserverkeklabel",
  "applicationserverkeklabel",
  // A gateway's credentials, and the token that lets a downlink out through it.
  "lbslnssecret",
  "targetcupskey",
  "secret",
  "uplinktoken",
  // Credentials of a person or a program.
  "password",
  "token",
  "apikey",
]);

/** The most levels of lists and objects an answer may nest; a device's deepest known one is under 12. */
export const MAX_JSON_DEPTH = 32;

/** An answer nested past `MAX_JSON_DEPTH`. */
export class AnswerTooDeepError extends Error {
  constructor() {
    super(`The answer nests past ${MAX_JSON_DEPTH} levels.`);
    this.name = "AnswerTooDeepError";
  }
}

/** Whether a member of this name is dropped. */
function isSecretName(name: string): boolean {
  return DROPPED.has(name.toLowerCase().replace(/[_-]/g, ""));
}

/**
 * A copy of a parsed JSON value without its secret members, at any depth; the name of each is added to `dropped`. The
 * token in each uplink a device's network state keeps is routine, so nothing under `recent_uplinks` is named.
 */
export function dropSecrets(value: unknown, dropped = new Set<string>(), depth = 0): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_JSON_DEPTH) throw new AnswerTooDeepError();
  if (Array.isArray(value)) return value.map((item) => dropSecrets(item, dropped, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => {
        const secret = isSecretName(name);
        if (secret) dropped.add(name);
        return !secret;
      })
      .map(([name, member]) => [name, dropSecrets(member, name === "recent_uplinks" ? new Set() : dropped, depth + 1)]),
  );
}
