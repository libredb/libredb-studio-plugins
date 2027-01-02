/**
 * The closed tables of the requests the package sends: the client takes one by its name, and nothing else forms a path.
 * Each request to an archive is a GET that searches or reads metadata, so nothing is stored, changed or deleted, and no
 * image is fetched. The one POST beside them asks for a token.
 */

interface Route {
  readonly method: "GET" | "POST";
  /** What stands behind the base path. */
  readonly path: string;
  /** What a sign-in without the right to it may not do. */
  readonly does: string;
}

const STUDY = "/studies/{study}";
const SERIES = `${STUDY}/series/{series}`;
const INSTANCE = `${SERIES}/instances/{instance}`;

export const DICOMWEB_ROUTES = Object.freeze({
  studies: { method: "GET", path: "/studies", does: "search studies" },
  series: { method: "GET", path: "/series", does: "search series" },
  instances: { method: "GET", path: "/instances", does: "search instances" },
  studySeries: { method: "GET", path: `${STUDY}/series`, does: "search the series of this study" },
  studyInstances: { method: "GET", path: `${STUDY}/instances`, does: "search the instances of this study" },
  seriesInstances: { method: "GET", path: `${SERIES}/instances`, does: "search the instances of this series" },
  studyMetadata: { method: "GET", path: `${STUDY}/metadata`, does: "read the metadata of this study" },
  seriesMetadata: { method: "GET", path: `${SERIES}/metadata`, does: "read the metadata of this series" },
  instanceMetadata: { method: "GET", path: `${INSTANCE}/metadata`, does: "read the metadata of this instance" },
} satisfies Record<string, Route>);

/** The request for a token, at the address the user typed. */
export const TOKEN_ROUTE = Object.freeze({ method: "POST" } satisfies Pick<Route, "method">);

export type RouteName = keyof typeof DICOMWEB_ROUTES;
export type MetadataRoute = Extract<RouteName, `${string}Metadata`>;
export type SearchRoute = Exclude<RouteName, MetadataRoute>;

/** The UIDs a path names. */
export interface Uids {
  readonly study?: string;
  readonly series?: string;
  readonly instance?: string;
}

export interface DicomwebRequest {
  readonly route: RouteName;
  readonly uids?: Uids;
  /** The parameters of a search, as `queryOf` writes them. */
  readonly query?: string;
  /** The values of the editor's text that a sentence about this request must not repeat. */
  readonly hides?: readonly string[];
}

/** Numbers with dots between them, none with a zero in front, as the standard writes a UID. */
const UID = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))+$/;
const MAX_UID = 64;

export const isUid = (text: string): boolean => text.length <= MAX_UID && UID.test(text);

/** The path of `request` behind the base path. */
export function pathOf({ route, uids = {} }: Pick<DicomwebRequest, "route" | "uids">): string {
  return DICOMWEB_ROUTES[route].path.replace(/\{([a-z]+)\}/g, (_, level: keyof Uids) => {
    const uid = uids[level] ?? "";
    if (!isUid(uid)) throw new Error(`The route ${route} was asked without the UID of its ${level}`);
    return uid;
  });
}

/**
 * Parameters as an address holds them. The comma between the members of a list stays as it is, since an archive may
 * read an escaped one as a sign of the value; every other sign that is no letter or digit is escaped.
 */
export const queryOf = (pairs: readonly (readonly [name: string, value: string])[]): string =>
  pairs.map(([name, value]) => `${name}=${encodeURIComponent(value).replaceAll("%2C", ",")}`).join("&");
