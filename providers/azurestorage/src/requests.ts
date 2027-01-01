/**
 * The closed table of requests, and how one of them becomes an address. Nothing else in the package writes a path, a
 * parameter or a method, and every row reads: a request that is not here cannot be sent.
 *
 * The address of messages needs the most care. The same path takes messages from the queue and hides them from their
 * reader, unless its query holds `peekonly=true` in exactly these letters. So one row holds that path, its query is one
 * text with the number of messages behind it, and the name of a queue cannot bring a slash or a question mark.
 */
import type { Service } from "./account-host";
import { refusedBeforeSend } from "./errors";

/** Where the entities of a table go on: a partition without a row is a place of its own. */
export interface EntityPlace {
  readonly partition: string;
  readonly row: string | undefined;
}

/** What each row is asked for with. */
interface Asked {
  readonly containers: { readonly count: number; readonly prefix?: string; readonly marker?: string };
  readonly container: { readonly container: string };
  readonly blobs: {
    readonly container: string;
    readonly count: number;
    readonly prefix?: string;
    readonly delimiter?: string;
    readonly marker?: string;
    readonly include?: readonly string[];
  };
  readonly blob: { readonly container: string; readonly blob: string };
  /** The bytes `from` to `to`, both counted, of the state of the blob that `etag` names, held without its quotes. */
  readonly bytes: {
    readonly container: string;
    readonly blob: string;
    readonly from: number;
    readonly to: number;
    readonly etag: string;
  };
  readonly accountInformation: object;
  readonly tables: { readonly count: number; readonly next?: string };
  readonly entities: {
    readonly table: string;
    readonly count: number;
    readonly filter?: string;
    readonly select?: readonly string[];
    readonly next?: EntityPlace;
  };
  readonly queues: { readonly count: number; readonly marker?: string };
  readonly queue: { readonly queue: string };
  readonly peek: { readonly queue: string; readonly count: number };
}

export type RowName = keyof Asked;
export type AzureRequest<Row extends RowName = RowName> = {
  readonly [Name in Row]: { readonly row: Name } & Asked[Name];
}[Row];

type Headers = Readonly<Record<string, string>>;

interface Address {
  /** The path under the account, as it is sent. */
  readonly path: string;
  readonly query: string;
  readonly headers?: Headers;
}

/** A row of the table. */
export interface RequestRow<Of = never> {
  readonly service: Service;
  readonly method: "GET" | "HEAD";
  /** What the request does, after "may not". */
  readonly does: string;
  /** What a SAS needs for it, and the role an application or a person needs. */
  readonly permission: string;
  readonly role: string;
  /** The names of the parameters it may have. */
  readonly query: readonly string[];
  readonly address: (asked: Of) => Address;
}

/** `text` with every character but the unreserved ones as its escape, which is how the transports take it. */
export function encoded(text: string): string {
  if (!text.isWellFormed()) throw refusedBeforeSend("A text holds half of a character, which cannot be sent.");
  return encodeURIComponent(text).replace(/[!'()*]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The parameters that have a value, in the order they are written in. */
function queryOf(parameters: Readonly<Record<string, string | number | undefined>>): string {
  return Object.entries(parameters)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([name, value]) => `${encoded(name)}=${encoded(String(value))}`)
    .join("&");
}

const CONTAINER_OR_QUEUE = /^\$?[a-z0-9-]{1,63}$/;
const TABLE = /^\$?[A-Za-z0-9]{3,63}$/;
const BLOB_NAME_MAX = 1_024;
/** The most messages a queue shows at once. */
export const PEEK_MAX = 32;

function container(name: string): string {
  if (CONTAINER_OR_QUEUE.test(name)) return encoded(name);
  throw refusedBeforeSend("A container is named with at most 63 lower-case letters, digits and hyphens.");
}

function queue(name: string): string {
  if (CONTAINER_OR_QUEUE.test(name)) return encoded(name);
  throw refusedBeforeSend("A queue is named with at most 63 lower-case letters, digits and hyphens.");
}

function table(name: string): string {
  if (TABLE.test(name)) return encoded(name);
  throw refusedBeforeSend("A table is named with 3 to 63 letters and digits.");
}

function blob(name: string): string {
  if (name === "" || name.length > BLOB_NAME_MAX) {
    throw refusedBeforeSend("A blob is named with 1 to 1,024 characters.");
  }
  const segments = name.split("/");
  // What reads an address takes such a segment out, so the request would name another blob.
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw refusedBeforeSend("A name with a . or .. between slashes cannot stand in an address.");
  }
  return segments.map(encoded).join("/");
}

/** The one query the address of messages is asked with, to which the number of messages is added. */
const PEEK = "peekonly=true&numofmessages=";

function peek(count: number): string {
  if (!Number.isInteger(count) || count < 1 || count > PEEK_MAX) {
    throw refusedBeforeSend(`A queue shows 1 to ${PEEK_MAX} messages at once.`);
  }
  return `${PEEK}${count}`;
}

const BLOB_READER = "the role Storage Blob Data Reader";
const TABLE_READER = "the role Storage Table Data Reader";
const QUEUE_READER = "the role Storage Queue Data Reader";

const ROWS: { readonly [Name in RowName]: RequestRow<Asked[Name]> } = {
  containers: {
    service: "blob",
    method: "GET",
    does: "list containers",
    permission: "the permission l and the resource type s",
    role: `${BLOB_READER} on the account`,
    query: ["comp", "maxresults", "prefix", "marker"],
    address: ({ count, prefix, marker }) => ({
      path: "/",
      query: queryOf({ comp: "list", maxresults: count, prefix, marker }),
    }),
  },
  container: {
    service: "blob",
    method: "HEAD",
    does: "read the properties of a container",
    permission: "to be one of the account, with the permission r and the resource type c",
    role: BLOB_READER,
    query: ["restype"],
    address: (asked) => ({ path: `/${container(asked.container)}`, query: queryOf({ restype: "container" }) }),
  },
  blobs: {
    service: "blob",
    method: "GET",
    does: "list blobs",
    permission: "the permission l",
    role: BLOB_READER,
    query: ["restype", "comp", "prefix", "delimiter", "marker", "maxresults", "include"],
    address: ({ prefix, delimiter, marker, count, include, ...asked }) => ({
      path: `/${container(asked.container)}`,
      query: queryOf({
        restype: "container",
        comp: "list",
        prefix,
        delimiter,
        marker,
        maxresults: count,
        include: include?.join(","),
      }),
    }),
  },
  blob: {
    service: "blob",
    method: "HEAD",
    does: "read the properties of a blob",
    permission: "the permission r",
    role: BLOB_READER,
    query: [],
    address: (asked) => ({ path: `/${container(asked.container)}/${blob(asked.blob)}`, query: "" }),
  },
  bytes: {
    service: "blob",
    method: "GET",
    does: "read blobs",
    permission: "the permission r",
    role: BLOB_READER,
    query: [],
    address: ({ from, to, etag, ...asked }) => ({
      path: `/${container(asked.container)}/${blob(asked.blob)}`,
      query: "",
      headers: { "x-ms-range": `bytes=${from}-${to}`, "if-match": `"${etag}"` },
    }),
  },
  accountInformation: {
    service: "blob",
    method: "GET",
    does: "read the kind of the account",
    permission: "the permission r",
    role: "a role with the action blobServices/getInfo/action",
    query: ["restype", "comp"],
    address: () => ({ path: "/", query: queryOf({ restype: "account", comp: "properties" }) }),
  },
  tables: {
    service: "table",
    method: "GET",
    does: "list tables",
    permission: "the permission l",
    role: TABLE_READER,
    query: ["$top", "NextTableName"],
    address: ({ count, next }) => ({ path: "/Tables", query: queryOf({ $top: count, NextTableName: next }) }),
  },
  entities: {
    service: "table",
    method: "GET",
    does: "read entities",
    permission: "the permission r",
    role: TABLE_READER,
    query: ["$filter", "$select", "$top", "NextPartitionKey", "NextRowKey"],
    address: ({ filter, select, count, next, ...asked }) => ({
      path: `/${table(asked.table)}()`,
      query: queryOf({
        $filter: filter,
        $select: select?.join(","),
        $top: count,
        NextPartitionKey: next?.partition,
        NextRowKey: next?.row,
      }),
    }),
  },
  queues: {
    service: "queue",
    method: "GET",
    does: "list queues",
    permission: "the permission l and the resource type s",
    role: `${QUEUE_READER} on the account`,
    query: ["comp", "maxresults", "marker"],
    address: ({ count, marker }) => ({ path: "/", query: queryOf({ comp: "list", maxresults: count, marker }) }),
  },
  queue: {
    service: "queue",
    method: "HEAD",
    does: "read the properties of a queue",
    permission: "the permission r",
    role: QUEUE_READER,
    query: ["comp"],
    address: (asked) => ({ path: `/${queue(asked.queue)}`, query: queryOf({ comp: "metadata" }) }),
  },
  peek: {
    service: "queue",
    method: "GET",
    does: "read messages",
    permission: "the permission r",
    role: QUEUE_READER,
    query: ["peekonly", "numofmessages"],
    address: ({ count, ...asked }) => ({ path: `/${queue(asked.queue)}/messages`, query: peek(count) }),
  },
};

/** Every request the package can send. */
export const AZURE_REQUESTS: Readonly<Record<RowName, RequestRow>> = Object.freeze(ROWS);

/** A request as it is sent, without what a sign-in adds to it. */
export interface RequestTarget {
  readonly service: Service;
  readonly method: "GET" | "HEAD";
  readonly path: string;
  readonly query: string;
  readonly headers: Headers;
}

/** The address `request` is sent to, `basePath` being what stands before every path of the connection. */
export function targetOf(request: AzureRequest, basePath: string): RequestTarget {
  const { service, method, address } = ROWS[request.row] as RequestRow<AzureRequest>;
  const { path, query, headers = {} } = address(request);
  return { service, method, path: `${basePath}${path}`, query, headers };
}

/** The container, table or queue a request is for, undefined for one of the account. */
export function resourceOf(request: AzureRequest): Resource | undefined {
  if ("container" in request) return { kind: "container", name: request.container };
  if ("table" in request) return { kind: "table", name: request.table };
  if ("queue" in request) return { kind: "queue", name: request.queue };
  return undefined;
}

export interface Resource {
  readonly kind: "container" | "table" | "queue";
  readonly name: string;
}

/** Whether two names are one resource: the service reads a table's whatever the case of its letters. */
export function isSameResource(one: Resource, other: Resource): boolean {
  const written = ({ kind, name }: Resource): string => (kind === "table" ? name.toLowerCase() : name);
  return one.kind === other.kind && written(one) === written(other);
}
