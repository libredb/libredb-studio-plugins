/**
 * Addresses that somebody else wrote, as what stands behind the base path: a link of the server to the next page, and a
 * whole address in the editor. Nothing of a scheme or a host is ever used: what is sent goes to the configured address.
 *
 * A link is read as it is written and never by the URL parser, which takes the dots out of a path before anything
 * could look at them. Its path may hold plain segments alone, so no sign that another reader takes for a slash, a dot
 * or the name of an operation gets through.
 */
import { FhirError, notSent } from "./errors";
import type { FhirRequest } from "./routes";

/** The addresses of one server: the configured one, and the one it states as its own. */
export interface Addresses {
  /** The configured base path, without an end slash. */
  readonly basePath: string;
  /** The configured address as a whole, without an end slash. */
  readonly address: string;
  readonly stated: string | undefined;
}

/** What a link may hold as the address of a GET, and as a form. */
const MAX_LINK = 8_192;
const MAX_FORM = 1_048_576;
const ORIGIN = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#\\]*/i;
const PLAIN_PATH = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)*\/?$/;

const OUT = "The server's link to the next page leads out of the base path, so it is not followed. Check Base path.";
const TOO_LONG =
  "The server's link to the next page is too long to be sent, so it is not followed. Narrow the search until one answer holds it.";
const IN_AN_ADDRESS =
  "The server's link to the next page holds a filter of this search in an address, where logs would keep its value, so it is not followed. Narrow the search until one answer holds it.";
const ELSEWHERE =
  "This address is not the one of this connection. Write what stands behind the base path, such as Patient?name=...";

const withoutOrigin = (address: string): string => address.replace(ORIGIN, "");
const withoutEnd = (path: string): string => path.replace(/\/$/, "");

/** What stands in `text` behind `path`, where that is there as whole segments. */
function behind(text: string, path: string): string | undefined {
  if (!text.startsWith(path)) return undefined;
  const rest = text.slice(path.length);
  return rest === "" || /^[/?]/.test(rest) ? rest : undefined;
}

/** `query` in the form every server reads alike, each name with a value. */
const queryOf = (query: string): string =>
  [...new URLSearchParams(query)].map((pair) => pair.map(encoded).join("=")).join("&");

/** `text` as an address holds it, with the five marks `encodeURIComponent` leaves. */
const encoded = (text: string): string =>
  encodeURIComponent(text).replaceAll(/[!'()*]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);

/** What is sent for `link`, the server's own, in `search` or in a history, which is none. */
export function nextRequest(
  link: string,
  { basePath, stated }: Addresses,
  search: { readonly kind: string; readonly filters: readonly string[] } | undefined,
): FhirRequest {
  const bases = [basePath, ...(stated === undefined ? [] : [withoutEnd(withoutOrigin(stated))])]
    // The longer one first: where one of them is the root of its host, every path stands behind it.
    .toSorted((left, right) => right.length - left.length);
  const path = withoutOrigin(link);
  const rest = bases.map((base) => behind(path, base)).find((each) => each !== undefined);
  if (rest === undefined || /[\p{Cc}#]/u.test(rest)) throw new FhirError("query", OUT);
  if (rest.length > MAX_FORM) throw new FhirError("query", TOO_LONG);
  const at = rest.indexOf("?");
  const [place, query] = at === -1 ? [rest, ""] : [rest.slice(0, at), rest.slice(at + 1)];
  if (!PLAIN_PATH.test(place) || /\/\$|^\/\//.test(place)) throw new FhirError("query", OUT);
  // A link that repeats the search goes out as the search did, so its values stand in no address there either.
  const pairs = new URLSearchParams(query);
  if (search !== undefined && query !== "") {
    const { kind, filters } = search;
    if ([`/${kind}`, `/${kind}/_search`].includes(withoutEnd(place))) {
      return { route: "search", kind, form: pairs.toString() };
    }
    if (filters.some((name) => pairs.has(name))) throw new FhirError("query", IN_AN_ADDRESS);
  }
  if (rest.length > MAX_LINK) throw new FhirError("query", TOO_LONG);
  return { route: "page", rest: place, query: queryOf(query) };
}

/** The origin of an address in the one way a URL writes it, or undefined for none or for one with a user in it. */
function originOf(address: string): string | undefined {
  const [written] = ORIGIN.exec(address) ?? [];
  if (written === undefined || written.includes("@") || !URL.canParse(written)) return undefined;
  return new URL(written).origin;
}

/** What stands behind the base path in a whole address of the editor's text. */
export function pastedRest(text: string, { address, stated }: Addresses): string {
  const origin = originOf(text);
  for (const own of [address, ...(stated === undefined ? [] : [withoutEnd(stated)])]) {
    const rest =
      origin !== undefined && origin === originOf(own) ? behind(withoutOrigin(text), withoutOrigin(own)) : undefined;
    if (rest !== undefined) return rest;
  }
  throw notSent(ELSEWHERE);
}
