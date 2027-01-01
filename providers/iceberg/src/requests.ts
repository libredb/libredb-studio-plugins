/**
 * The closed table of requests: every one the package can send to a catalog, and each of them reads. A caller names a
 * request and hands over what it is about, a namespace, a name or the token of a page; its address is formed here and
 * nowhere else. The request for a token is not among them (sign-in.ts), and neither is the one for storage credentials.
 */
import { refusedBeforeSend } from "./errors";
import { shownName } from "./shown";

/** What the catalog's configuration says of its addresses. */
export interface Catalog {
  /** What stands between `/v1/` and a route, encoded, or undefined for nothing. */
  readonly prefix: string | undefined;
  /** What joins the parts of a namespace in an address, encoded. */
  readonly separator: string;
}

/** The part of a list: the token of its page, empty for the first one, and the most names it may have. */
interface Page {
  readonly pageToken: string;
  readonly pageSize: number;
}

interface InNamespace {
  readonly namespace: readonly string[];
}

export type IcebergRequest =
  | { readonly name: "config"; readonly warehouse?: string | undefined }
  | ({ readonly name: "namespaces"; readonly parent?: readonly string[] | undefined } & Page)
  | ({ readonly name: "namespace" } & InNamespace)
  | ({ readonly name: "tables" | "views" } & InNamespace & Page)
  | ({ readonly name: "table"; readonly table: string; readonly snapshots: "all" | "refs" } & InNamespace)
  | ({ readonly name: "view"; readonly view: string } & InNamespace);

export type RequestName = IcebergRequest["name"];
type RequestOf<Name extends RequestName> = Extract<IcebergRequest, { readonly name: Name }>;

interface Formed {
  /** What stands behind `/v1/`, and behind the prefix where the request has one. */
  readonly path: string;
  readonly query?: readonly (readonly [name: string, value: string])[];
}

interface RequestRow<Request> {
  readonly method: "GET";
  /** What a sign-in without the right is told it may not do. */
  readonly does: string;
  /** Whether the catalog's prefix stands before the path. */
  readonly behindPrefix: boolean;
  form(request: Request, separator: string): Formed;
}

/** The longest path and query of one request, which is the transport's. */
const MAX_TARGET = 16_384;
const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** `text` as a part of an address, byte by byte. */
export function encoded(text: string): string {
  let written = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const character = String.fromCharCode(byte);
    written += UNRESERVED.test(character) ? character : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return written;
}

/** Fails for a name without a character, which a catalog may list and no address can hold. */
function requireCharacters(name: string): void {
  if (name === "") throw refusedBeforeSend("A name without a character cannot stand in an address.");
}

/** A segment of a path, which `.` and `..` cannot be: a reader of addresses takes them for steps, encoded or not. */
function segment(text: string, name: string): string {
  requireCharacters(name);
  if (text === "." || text === "..") {
    throw refusedBeforeSend(`The name ${name} cannot stand in an address, where it is a step to another one.`);
  }
  return text;
}

/** The names of a namespace in one text. A name that holds the separator itself would be read as two. */
function joined(namespace: readonly string[], separator: string): string {
  namespace.forEach(requireCharacters);
  const between = decodeURIComponent(separator);
  const text = namespace.join(between);
  if (text.split(between).length !== namespace.length) {
    throw refusedBeforeSend(
      `This catalog joins the names of namespaces with ${shownName(between)}, so a namespace whose own name holds that cannot be asked for.`,
    );
  }
  return text;
}

/** A namespace as one segment of a path, where the separator stands as the catalog wrote it. */
function namespaceSegment(namespace: readonly string[], separator: string): string {
  const text = joined(namespace, separator);
  segment(text, text);
  return namespace.map(encoded).join(separator);
}

const pageOf = ({ pageToken, pageSize }: Page): NonNullable<Formed["query"]> => [
  ["pageToken", pageToken],
  ["pageSize", String(pageSize)],
];

const get = <Request>(
  does: string,
  form: RequestRow<Request>["form"],
  { behindPrefix = true }: { readonly behindPrefix?: boolean } = {},
): RequestRow<Request> => Object.freeze({ method: "GET", does, behindPrefix, form });

const listIn = (what: "tables" | "views") =>
  get(`list the ${what} of this namespace`, (request: RequestOf<"tables" | "views">, separator) => ({
    path: `namespaces/${namespaceSegment(request.namespace, separator)}/${what}`,
    query: pageOf(request),
  }));

export const ICEBERG_REQUESTS: { readonly [Name in RequestName]: RequestRow<RequestOf<Name>> } = Object.freeze({
  config: get(
    "read the catalog's configuration",
    ({ warehouse }: RequestOf<"config">) => ({
      path: "config",
      query: warehouse === undefined ? [] : [["warehouse", warehouse]],
    }),
    { behindPrefix: false },
  ),
  namespaces: get("list namespaces", (request: RequestOf<"namespaces">, separator) => ({
    path: "namespaces",
    query: [
      ...(request.parent === undefined ? [] : [["parent", joined(request.parent, separator)] as const]),
      ...pageOf(request),
    ],
  })),
  namespace: get("read this namespace", ({ namespace }: RequestOf<"namespace">, separator) => ({
    path: `namespaces/${namespaceSegment(namespace, separator)}`,
  })),
  tables: listIn("tables"),
  table: get("read this table", ({ namespace, table, snapshots }: RequestOf<"table">, separator) => ({
    path: `namespaces/${namespaceSegment(namespace, separator)}/tables/${segment(encoded(table), table)}`,
    query: [["snapshots", snapshots]],
  })),
  views: listIn("views"),
  view: get("read this view", ({ namespace, view }: RequestOf<"view">, separator) => ({
    path: `namespaces/${namespaceSegment(namespace, separator)}/views/${segment(encoded(view), view)}`,
  })),
});

/** The address of `request` on a catalog whose paths begin with `base`. */
export function targetOf(
  request: IcebergRequest,
  base: string,
  { prefix, separator }: Catalog,
): { readonly path: string; readonly query: string } {
  const { form, behindPrefix } = ICEBERG_REQUESTS[request.name] as RequestRow<IcebergRequest>;
  const formed = form(request, separator);
  const path = `${base}/v1/${behindPrefix && prefix !== undefined ? `${prefix}/` : ""}${formed.path}`;
  const query = (formed.query ?? []).map(([name, value]) => `${name}=${encoded(value)}`).join("&");
  if (path.length + 1 + query.length > MAX_TARGET) {
    throw refusedBeforeSend("This name is longer than an address can hold.");
  }
  return { path, query };
}

/** Whether `name` of a list can be asked for: a catalog may hold one that no address can. */
export function isAskable(request: IcebergRequest, base: string, catalog: Catalog): boolean {
  try {
    targetOf(request, base, catalog);
    return true;
  } catch {
    return false;
  }
}
