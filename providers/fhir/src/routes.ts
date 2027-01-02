/**
 * The closed tables of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * Each of them reads. The one POST to the server is a search, whose parameters stand in its form and in no address; the
 * one POST beside it asks for a token.
 */

interface Route {
  readonly method: "GET" | "POST";
  /** What stands behind the base path. */
  readonly path: string;
  /** What a sign-in without the right to it may not do. */
  readonly does: string;
}

export const FHIR_ROUTES = Object.freeze({
  description: { method: "GET", path: "/metadata", does: "read the server's description" },
  search: { method: "POST", path: "/{kind}/_search", does: "search this kind of record" },
  record: { method: "GET", path: "/{kind}/{id}", does: "read this record" },
  history: { method: "GET", path: "/{kind}/{id}/_history", does: "read the history of this record" },
  version: { method: "GET", path: "/{kind}/{id}/_history/{version}", does: "read this version" },
  /** A place the server handed out, which links.ts checked. */
  page: { method: "GET", path: "{rest}", does: "read the next page" },
} satisfies Record<string, Route>);

/** The request for a token, at the address the user typed. */
export const TOKEN_ROUTE = Object.freeze({ method: "POST" } satisfies Pick<Route, "method">);

export type RouteName = keyof typeof FHIR_ROUTES;

export interface FhirRequest {
  readonly route: RouteName;
  readonly kind?: string;
  readonly id?: string;
  readonly version?: string;
  /** What stands behind the base path of a page, and its query. */
  readonly rest?: string;
  readonly query?: string;
  /** The parameters of a search, as the form they are sent in. */
  readonly form?: string;
  /** The values of the editor's text that a sentence about this request must not repeat. */
  readonly hides?: readonly string[];
}

/** A kind of record as the standard writes one. */
export const KIND = /^[A-Z][A-Za-z]{1,63}$/;
/** An id or a number of a version as the standard writes one. */
const ID = /^[A-Za-z0-9.-]{1,64}$/;

export const isId = (text: string): boolean => ID.test(text) && text !== "." && text !== "..";

/** The path of `request` behind the base path, and the query of a page. */
export function targetOf(request: FhirRequest): { readonly path: string; readonly query: string } {
  const { route, kind = "", id = "", version = "", rest = "", query = "" } = request;
  const { path } = FHIR_ROUTES[route];
  if (path.includes("{kind}") && !KIND.test(kind)) throw new Error(`The route ${route} was asked without a kind`);
  if (path.includes("{id}") && !isId(id)) throw new Error(`The route ${route} was asked without an id`);
  if (path.includes("{version}") && !isId(version)) throw new Error(`The route ${route} was asked without a version`);
  if (route === "page") return { path: rest, query };
  const named = { "{kind}": kind, "{id}": id, "{version}": version };
  return { path: path.replace(/\{[a-z]+\}/g, (name) => named[name as keyof typeof named]), query: "" };
}
