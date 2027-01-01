/**
 * An in-process catalog behind the routes the package asks for, answering in the forms the live servers answered in
 * (tests/fixtures). It records every request, and a test can take one over to refuse, hold or break it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { CLIENT_ID, CLIENT_SECRET } from "./credentials";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** A text is sent as it is, anything else as JSON. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly method: string;
  /** The path as it was sent, without the query. */
  readonly path: string;
  readonly query: URLSearchParams;
  /** The method, the path and the query. */
  readonly target: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** Answers a request in the catalog's place, or takes the response over by answering `null`; undefined leaves it. */
export type TakeOver = (request: Recorded, response: ServerResponse) => Answer | null | undefined | Promise<Answer>;

type Objects = Readonly<Record<string, unknown>>;

export interface Namespace {
  readonly properties?: Readonly<Record<string, string>>;
  readonly tables?: Objects;
  readonly views?: Objects;
}

/** The namespaces of a catalog, each by its parts with a `/` between them. */
export type World = Readonly<Record<string, Namespace>>;

export interface Catalog {
  readonly port: number;
  readonly requests: Recorded[];
  readonly sockets: { dialled: number; open: number };
  /** The tokens that were given, in order. */
  readonly tokens: string[];
  /** The tokens the catalog takes. Undefined for a catalog without a sign-in. */
  accepts: ((authorization: string | undefined) => boolean) | undefined;
  world: World;
  /** What the configuration answers besides its usual members. */
  config: Readonly<Record<string, unknown>>;
  /** The most names of a page, whatever is asked for. */
  pageSize: number;
  expiresIn: number | string | undefined;
  take: TakeOver | undefined;
  /** The targets asked for so far, in order. */
  asked(): string[];
  close(): Promise<void>;
}

export const error = (status: number, type: string, message: string): Answer => ({
  status,
  body: { error: { message, type, code: status, stack: ["at org.example.Secret.stack(Secret.java:1)"] } },
});

const SEPARATOR = "\u001f";

/** The catalog's own part of its addresses, which its configuration states. */
export const PREFIX = "lake";

export async function catalogServer(tls?: {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string;
  readonly requestCert?: boolean;
}): Promise<Catalog> {
  const requests: Recorded[] = [];
  const sockets = { dialled: 0, open: 0 };
  const tokens: string[] = [];

  /** One page of a list, whose token is the place of its first name. */
  function page(member: string, all: readonly unknown[], query: URLSearchParams): Answer {
    const from = Number(query.get("pageToken") ?? "0");
    const size = Math.min(catalog.pageSize, Number(query.get("pageSize") ?? all.length));
    const next = from + size;
    return { body: { [member]: all.slice(from, next), "next-page-token": next < all.length ? String(next) : null } };
  }

  function token(text: string): Answer {
    const form = new URLSearchParams(text);
    if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) {
      return { status: 401, body: { error: "invalid_client", error_description: "The client is not known" } };
    }
    const given = `issued-token-${tokens.length + 1}-4b1d77`;
    tokens.push(given);
    return {
      body: { access_token: given, token_type: "bearer", expires_in: catalog.expiresIn, scope: "unused" },
    };
  }

  function namespaces(query: URLSearchParams): Answer {
    const parent = query.get("parent")?.split(SEPARATOR).join("/");
    const names = Object.keys(catalog.world);
    if (parent !== undefined && !names.includes(parent)) {
      return error(404, "NoSuchNamespaceException", `Namespace does not exist: ${parent}`);
    }
    const depth = parent === undefined ? 1 : parent.split("/").length + 1;
    const below = names.filter(
      (name) => name.split("/").length === depth && (parent === undefined || name.startsWith(`${parent}/`)),
    );
    return page(
      "namespaces",
      below.map((name) => name.split("/")),
      query,
    );
  }

  function answer({ path, query, text, headers }: Recorded): Answer {
    if (path === "/v1/oauth/tokens") return token(text);
    const accepts = catalog.accepts;
    if (accepts !== undefined && !accepts(headers.authorization)) {
      return error(401, "NotAuthorizedException", "Not authorized");
    }
    if (path === "/v1/config") {
      const warehouse = query.get("warehouse");
      if (warehouse !== null && warehouse !== "main") {
        return error(404, "NotFoundException", `Unable to find warehouse ${warehouse}`);
      }
      return { body: { defaults: {}, overrides: { prefix: PREFIX }, ...catalog.config } };
    }
    const [, version, prefix, first, ...rest] = path.split("/");
    if (version !== "v1" || prefix !== PREFIX || first !== "namespaces") {
      return error(400, "BadRequestException", `No route for request: ${path}`);
    }
    if (rest.length === 0) return namespaces(query);
    const [name = "", kind, object] = rest.map(decodeURIComponent);
    const parts = name.split(SEPARATOR);
    const own = catalog.world[parts.join("/")];
    if (own === undefined)
      return error(404, "NoSuchNamespaceException", `Namespace does not exist: ${parts.join(".")}`);
    if (kind === undefined) return { body: { namespace: parts, properties: own.properties ?? {} } };
    const objects = (kind === "tables" ? own.tables : own.views) ?? {};
    if (object === undefined) {
      const identifiers = Object.keys(objects).map((each) => ({ namespace: parts, name: each }));
      return page("identifiers", identifiers, query);
    }
    if (!Object.hasOwn(objects, object)) {
      const type = kind === "tables" ? "NoSuchTableException" : "NoSuchViewException";
      return error(404, type, `It does not exist: ${parts.join(".")}.${object}`);
    }
    return { body: objects[object] };
  }

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
    const target = incoming.url ?? "";
    const [path = "", query = ""] = target.split("?");
    const recorded: Recorded = {
      method: incoming.method ?? "",
      path,
      query: new URLSearchParams(query),
      target: `${incoming.method} ${target}`,
      text: Buffer.concat(chunks).toString("utf8"),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const taken = await catalog.take?.(recorded, response);
    if (taken === null) return;
    const { status = 200, headers = {}, body = "" } = taken ?? answer(recorded);
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  // A catalog keeps an idle connection for longer than a test runs, and a runtime's own few seconds end one.
  server.keepAliveTimeout = 200_000;
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const catalog: Catalog = {
    port: (server.address() as AddressInfo).port,
    requests,
    sockets,
    tokens,
    accepts: undefined,
    world: {},
    config: {},
    pageSize: Number.POSITIVE_INFINITY,
    expiresIn: 3_600,
    take: undefined,
    asked: () => requests.map(({ target }) => target),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return catalog;
}
