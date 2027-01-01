/**
 * The closed table of what the package may send. It names six requests, and none of them changes a directory: LDAP's
 * own requests that do (add, delete, modify, rename) have no form here, and no other module writes a request.
 */
import { boolean, element, integer, octets, TAG } from "./ber";

const START_TLS = "1.3.6.1.4.1.1466.20037";
const WHO_AM_I = "1.3.6.1.4.1.4203.1.11.3";
export const PAGED_RESULTS = "1.2.840.113556.1.4.319";
/** Shows a referral as the entry it is stored as (RFC 3296). */
const MANAGE_DSA_IT = "2.16.840.1.113730.3.4.2";

const VERSION = 3;
/** The tags of the parts that LDAP numbers itself. */
const SIMPLE = 0x80;
const SASL = 0xa3;
const EXTENDED_NAME = 0x80;
const CONTROLS = 0xa0;

export type Scope = "base" | "one" | "sub";
const SCOPES: Readonly<Record<Scope, number>> = Object.freeze({ base: 0, one: 1, sub: 2 });
const NEVER_DEREFERENCE = 0;

export interface Search {
  readonly base: string;
  readonly scope: Scope;
  /** The filter in its bytes (filter.ts). */
  readonly filter: Buffer;
  readonly attributes: readonly string[];
  /** The most entries the server is asked for, 0 for no number. */
  readonly sizeLimit?: number;
  /** In seconds. */
  readonly timeLimit?: number;
  readonly showsReferrals?: boolean;
}

/** Which page of a search is asked for: its size, and what the server gave to go on behind the last one. */
export interface PageOf {
  readonly size: number;
  readonly cookie: Buffer;
}

const sequence = (...parts: readonly Buffer[]): Buffer => element(TAG.sequence, ...parts);

const DEFAULT_TIME_LIMIT = 60;

function searchBody(search: Search): Buffer {
  const { base, scope, filter, attributes, sizeLimit = 0, timeLimit = DEFAULT_TIME_LIMIT } = search;
  return element(
    0x63,
    octets(base),
    integer(SCOPES[scope], TAG.enumerated),
    integer(NEVER_DEREFERENCE, TAG.enumerated),
    integer(sizeLimit),
    integer(timeLimit),
    boolean(false),
    filter,
    sequence(...attributes.map((name) => octets(name))),
  );
}

/** Each request as its bytes, without the number of its message. */
export const LDAP_REQUESTS = Object.freeze({
  bind: (user: string, password: string): Buffer =>
    element(0x60, integer(VERSION), octets(user), octets(password, SIMPLE)),
  // With the empty credentials the server needs no second step to hear that there are none.
  bindExternal: (): Buffer =>
    element(0x60, integer(VERSION), octets(""), element(SASL, octets("EXTERNAL"), octets(""))),
  startTls: (): Buffer => element(0x77, octets(START_TLS, EXTENDED_NAME)),
  whoAmI: (): Buffer => element(0x77, octets(WHO_AM_I, EXTENDED_NAME)),
  search: searchBody,
  unbind: (): Buffer => element(0x42),
});

/** The controls of a search, none of them critical: a server that does not know one answers without it. */
export function searchControls({ showsReferrals = false }: Search, page: PageOf | undefined): readonly Buffer[] {
  return [
    ...(page === undefined
      ? []
      : [sequence(octets(PAGED_RESULTS), octets(sequence(integer(page.size), octets(page.cookie))))]),
    ...(showsReferrals ? [sequence(octets(MANAGE_DSA_IT))] : []),
  ];
}

/** `body`, one of `LDAP_REQUESTS`, as the message `id`. */
export function message(id: number, body: Buffer, controls: readonly Buffer[] = []): Buffer {
  return sequence(integer(id), body, ...(controls.length === 0 ? [] : [element(CONTROLS, ...controls)]));
}
