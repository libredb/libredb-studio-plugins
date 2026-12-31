/**
 * The core a transport factory is built from: one connection's checks, its own keep-alive Agent, its socket queue,
 * close() and the dispatch of one request on that Agent.
 *
 * The text transport (`createTextTransport`) and the byte transport (`createByteTransport`) are both built from these.
 * None of them is exported from the entry: a provider package dials through the two transports.
 */
import {
  Agent as HttpAgent,
  type AgentOptions,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
  request as httpRequest,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIPv4, type LookupFunction, type Socket } from "node:net";
import { endpointUrl, type HttpOrigin, httpOrigin, originHost, redirectSentence } from "./endpoint";
import {
  abortFailure,
  deadlineFired,
  failureFrom,
  failuresOf,
  isPositiveInteger,
  type TransportFailures,
} from "./failures";
import { requestHeaderNamesOf } from "./headers";
import { type TlsMaterial, tlsConnectOptions } from "./tls";

/**
 * How long a pooled socket may sit idle before this side closes it (#1419): below the keep-alive of the servers this
 * transport talks to, so the client, never the server, ends an idle socket. One such server closes an idle keep-alive
 * connection after 5 s, and a request written on a pooled socket as the server closed it failed with ECONNRESET:
 * measured on 2026-10-03/04, 1 of 16 requests separated by 4.93 s pauses, none with 1 s pauses; that server's package
 * states the reading. Node and Bun both apply the Agent's `timeout` to a free socket only; a request in flight longer
 * than this is not cut by it.
 */
export const IDLE_SOCKET_MS = 4000;

const INVALID_MAX_SOCKETS = "Invalid maxSockets: expected a positive integer";
/** A request's byte cap that is not a positive integer, refused by both factories. */
export const INVALID_MAX_RESPONSE_BYTES = "Invalid maxResponseBytes: expected a positive integer";
const SCHEME_MISMATCH = "Invalid TLS settings: an https origin needs TLS material, and an http origin takes none";
const TLS_UNSTATED =
  "Invalid TLS settings: an https origin states whether the server's certificate is verified and the identity it is checked against";
/** The refusal of a lookup source that is not a function; the gRPC channel refuses with it too. */
export const LOOKUP_UNSTATED =
  "Invalid lookup: expected the source of the lookup this connection's sockets dial through";
/** The refusal of a source that answered neither a lookup nor null; the gRPC channel refuses with it too. */
export const LOOKUP_UNANSWERED = "Invalid lookup: the source answered neither a lookup nor null";
/** What a request is failed with when its transport is closed: kind "aborted", on every transport. */
export const CLOSED = "The connection was closed, so the request did not complete";
/** A 101 answer, refused on every transport as a network failure. */
export const SWITCHED_PROTOCOLS =
  "The server switched the connection to another protocol, and this transport reads HTTP only, so the response was not read";

/**
 * Asked once, with the origin's host, for the lookup every socket of a connection dials through: it throws its
 * refusal, answers the lookup, or answers null for the runtime's own resolver. A provider package passes its call's
 * socket egress service, `(host) => ctx.socketEgress.lookup(host)`.
 */
export type LookupSource = (host: string) => LookupFunction | null;

/** The host and port a server knows itself by: a host name, an IPv4 or an IPv6 address, and a port from 1 to 65535. */
export interface TransportAuthority {
  readonly host: string;
  readonly port: number;
}

const INVALID_AUTHORITY =
  "Invalid authority: expected the host and the port the server behind this connection knows itself by";

/** What every transport of a connection is built with. */
export interface TransportConnectionOptions {
  /** From httpOrigin(): host and port already validated. */
  readonly origin: HttpOrigin;
  /**
   * Absent: every request's Host is the origin's. Stated, it is this host and port, and nothing else changes: the
   * socket, its lookup, the TLS identity, the check of a request's URL and every sentence stay the origin's. For a
   * server behind a tunnel, whose origin is the tunnel's local end, and which answers only to its own name.
   */
  readonly authority?: TransportAuthority | undefined;
  /** null for plaintext; an https origin states its verification and the identity it checks. */
  readonly tls: TlsMaterial | null;
  /** The connection's in-flight bound. */
  readonly maxSockets: number;
  /** Set once per connection, the credential header among them. */
  readonly headers: Readonly<Record<string, string>>;
  /** How long a pooled socket may sit idle before the transport closes it; IDLE_SOCKET_MS when absent. */
  readonly idleSocketMs?: number;
  /**
   * The lower-case names a request may carry in its own `headers`, a closed list; none when absent. A name the
   * transport or the connection sets is refused when the transport is built.
   */
  readonly requestHeaderNames?: readonly string[];
  /** Stated, never defaulted: the source of the lookup every socket of this connection dials through. */
  readonly lookup: LookupSource;
  /** Stated, never defaulted: the caller's own errors, which build every refusal and every failure. */
  readonly failures: TransportFailures;
}

/**
 * How one request is settled, handed to the code that writes it once a socket slot is free. Every method is safe to
 * call after the request has settled: a second settlement is ignored.
 */
export interface Exchange<T> {
  /** The request node:http is writing, destroyed by a failure, and whether it closes its connection. */
  sent(outgoing: ClientRequest, closesConnection: boolean): void;
  /** The answer has arrived: from here until ended(), a network failure is a truncation. */
  answered(incoming: IncomingMessage): void;
  /** The body has ended. */
  ended(): void;
  /**
   * Answers the caller with `value`, whose body is still on the connection. The request keeps its slot until
   * resolve(), resolveCut() or a failure settles it, and a failure is told to `failed`, since the caller has its answer:
   * what it was, and whether the connection failed, where otherwise this side stopped the request.
   */
  handOver(value: T, failed: (failure: Error, ofConnection: boolean) => void): void;
  /**
   * Settles with `value`, the whole answer read, and frees the socket slot; false, with nothing resolved, when the
   * request had settled. Where the request or `closes` closes the connection, or the server may never read the
   * request's body (bodyMayBeUnread), the socket is destroyed, and the slot is freed only once it has closed, as in
   * resolveCut().
   */
  resolve(value: T, closes?: boolean): boolean;
  /**
   * resolve() for an answer cut short on purpose, whose request the caller destroys next: the slot is freed only once
   * `outgoing` has closed, because the Agent counts that socket against maxSockets until then, and a request handed to
   * it before then would wait in the Agent's own queue, where Node dials a socket even for a request cancelled there.
   */
  resolveCut(value: T, outgoing: ClientRequest): boolean;
  /** Settles with `failure`, destroys the request and its answer, and frees the socket slot. */
  fail(failure: Error): void;
  /** fail() with whatever the runtime raised, read by failureFrom. */
  failWith(error: unknown): void;
  /** Whether the request has settled: answered, failed, cancelled or stopped by close(). */
  settled(): boolean;
}

/** Marks the failure of a request that its signal stopped before anything of it left this process. */
const NEVER_SENT = Symbol("neverSent");

/**
 * `failure`, marked as that of a request that never left. The mark is not enumerable, so that no log shows it. An error
 * the package froze takes none, and its request counts as one that may have been sent.
 */
export function asNeverSent(failure: Error): Error {
  return Object.isExtensible(failure) ? Object.defineProperty(failure, NEVER_SENT, { value: true }) : failure;
}

/**
 * Whether `error` is the failure of a request that its signal stopped before anything of it left this process: it was
 * not asked for yet, or waited for one of the transport's sockets, for its lookup, its connect or its TLS handshake.
 * Its server has then not begun what the request asks for. False for every other value and wherever it is not known, as
 * for a request whose socket was ready and one that failed by itself: such a request may have been sent.
 */
export function neverSent(error: unknown): boolean {
  return error instanceof Error && NEVER_SENT in error;
}

/** What stops a request beside close(): `signal` at any time, and `signalUntilSent` until the request can be written. */
export interface RequestSignals {
  readonly signal: AbortSignal;
  readonly signalUntilSent?: AbortSignal | undefined;
}

export interface CoreSettings {
  readonly tls: TlsMaterial | null;
  readonly maxSockets: number;
  readonly idleSocketMs: number | undefined;
  /** The lookup the connection's source answered, or null for the runtime's own. */
  readonly lookup: LookupFunction | null;
  readonly failures: TransportFailures;
  /**
   * host:port as the connection names it, the port always written, when a deadline before the socket connected is
   * reported as "unreachable" naming it; null when it stays "timeout".
   */
  readonly unreachableEndpoint: string | null;
  /**
   * The server name of a handshake whose TLS identity is an address, set where the connection states its authority:
   * both runtimes take it from the Host then, which would be the authority's and no longer the origin's (measured on
   * Bun 1.5.0 and Node 24.24.0). "" for none.
   */
  readonly originServerName: string | undefined;
}

/** What both factories share: the connection's Agent, its socket queue, close() and the failure mapping. */
export interface TransportCore {
  readonly agent: HttpAgent;
  readonly send: typeof httpRequest | typeof httpsRequest;
  readonly failures: TransportFailures;
  isClosed(): boolean;
  /** Runs `begin` once a socket slot is free, or never when the request is stopped while it waits. */
  queue<T>(signals: RequestSignals, begin: (pending: Exchange<T>) => void): Promise<T>;
  close(): void;
}

/**
 * Whether the server may never read the body of a request it has answered whole, so that a later request on the same
 * connection would wait for its own deadline: the body is not written yet, or the answer refuses a request that
 * carried one. `writableFinished` cannot settle the second, since it says that the kernel took the bytes and not that
 * the server read them, and how many the kernel takes differs by system.
 *
 * One rule for both transports, though many engines answer a statement they cannot parse with a 400 on a healthy
 * connection. The next request then pays for a new one: one round trip more, two with TLS, and about 1 ms of work
 * (measured on Node 24.24.0 and Bun 1.5.0 with a round trip of 20 ms: 21 ms became 41 ms, and 63 ms with TLS). A
 * statement sent more than IDLE_SOCKET_MS after the last one pays that anyway, and no provider ties a session to a
 * socket: what a server keeps between requests is named in a header or a body.
 */
function bodyMayBeUnread(outgoing: ClientRequest, answer: IncomingMessage | undefined): boolean {
  if (!outgoing.writableFinished) return true;
  return (answer?.statusCode ?? 0) >= 400 && Number(outgoing.getHeader("content-length") ?? 0) > 0;
}

/**
 * One connection's Agent and queue: its own keep-alive Agent, never the global one. Nothing is opened here; the first
 * request opens the first socket.
 */
export function transportCore(settings: CoreSettings): TransportCore {
  const { tls, maxSockets, unreachableEndpoint, failures } = settings;
  // Every error the answered lookup hands a socket, but the resolver's own (syscall "getaddrinfo"), is kept, so a
  // request that fails with it rejects with the very object: the refusal is its source's, never a network failure of
  // this transport's wording, and a caller that records its refusal where it raised it finds the same object. The
  // callback's arguments pass through unchanged, for one answer and for `all: true` alike. A falsy error is success, as
  // node:net reads it, and only an object can be kept, so a lookup that calls back undefined, or an error that is no
  // object, never throws inside its callback; such an error is a network failure, as any other the runtime raises.
  const refusals = new WeakSet<object>();
  const resolverError = (error: object): boolean => (error as NodeJS.ErrnoException).syscall === "getaddrinfo";
  const answered = settings.lookup;
  const lookup: LookupFunction | null =
    answered === null
      ? null
      : (hostname, options, callback) =>
          answered(hostname, options, (error, ...answer) => {
            if (typeof error === "object" && error !== null && !resolverError(error)) refusals.add(error);
            (callback as (...args: unknown[]) => void)(error, ...answer);
          });
  const refused = (error: unknown): boolean => typeof error === "object" && error !== null && refusals.has(error);
  const shared: AgentOptions = {
    keepAlive: true,
    timeout: settings.idleSocketMs ?? IDLE_SOCKET_MS,
    maxSockets,
    ...(lookup === null ? {} : { lookup }),
  };
  // The TLS options are set once on the connection's Agent, which takes tlsConnectOptions as they are.
  const { originServerName } = settings;
  const named = originServerName === undefined ? {} : { servername: originServerName };
  const agent =
    tls === null ? new HttpAgent(shared) : new HttpsAgent({ ...shared, ...named, ...tlsConnectOptions(tls) });
  const send = tls === null ? httpRequest : httpsRequest;
  /**
   * Each request in flight or waiting for a socket, by the function that stops it. close() stops them all before it
   * destroys the Agent: destroying the Agent alone hands a queued request a new socket and sends it after the close.
   */
  const active = new Set<(failure: Error) => void>();
  let closed = false;
  /**
   * The transport holds the requests beyond maxSockets itself and hands one to the Agent only when a socket is free,
   * because the Agent keeps a request destroyed in its own queue and later dials a socket for it, so a cancel would
   * still cost a lookup and a handshake. A request stopped while it waits here never reaches the Agent, nor is it signed,
   * also where one signal stops it and the request ahead of it (start).
   */
  let sending = 0;
  const waiting: Array<() => void> = [];
  let draining = false;
  /** The next waiting request when a slot is free; none after close(), which stops every waiting request itself. */
  const startable = (): (() => void) | undefined => (!closed && sending < maxSockets ? waiting.shift() : undefined);
  /**
   * Starts waiting requests while a socket slot is free, in one loop. A request can fail as it starts, as a signer that
   * throws does, and its failure frees its slot and calls back in here; that call returns at once and this loop starts
   * the next, so a long queue of such failures never nests one start inside another and cannot overflow the stack.
   */
  const drain = (): void => {
    if (draining) return;
    draining = true;
    try {
      for (let start = startable(); start !== undefined; start = startable()) start();
    } finally {
      draining = false;
    }
  };
  const release = (): void => {
    sending -= 1;
    drain();
  };

  const queue = <T>({ signal, signalUntilSent }: RequestSignals, begin: (pending: Exchange<T>) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      // When the caller handed the request over: a deadline counts the wait for a slot as well.
      const queuedAt = Date.now();
      let outgoing: ClientRequest | undefined;
      let closesConnection = false;
      let incoming: IncomingMessage | undefined;
      let settled = false;
      let started = false;
      // Who is told of a failure: the request's caller, or what reads the answer once the caller was handed it.
      let refuse: (failure: Error, ofConnection: boolean) => void = reject;
      // The connection of an answer that was handed over: its reader may settle the request long after it closed, when
      // no event tells the close any more.
      let connection: Socket | undefined;
      let connectionClosed = false;
      const onConnectionClose = (): void => {
        connectionClosed = true;
      };
      // Set when the response callback runs and cleared when the body ends: a failure in between is a truncation.
      let responded = false;
      const settle = (closing?: ClientRequest | Socket): boolean => {
        if (settled) return false;
        settled = true;
        active.delete(fail);
        signal.removeEventListener("abort", onAbort);
        signalUntilSent?.removeEventListener("abort", onAbortUnsent);
        connection?.off("close", onConnectionClose);
        if (!started) waiting.splice(waiting.indexOf(start), 1);
        else if (closing === undefined || connectionClosed) release();
        // Both runtimes emit the request's close after the Agent has dropped its socket (measured on Bun 1.4.2 and
        // Node 24.14 and 26.10); close() destroys the socket too, so the slot is always freed. The socket's own close
        // comes after the Agent's listener for it, and after the answer's end even where the runtime destroyed the
        // socket before that end, when its `closed` is true already (measured on Bun 1.5.0 and Node 24.24.0).
        else closing.once("close", release);
        return true;
      };
      const fail = (failure: Error, ofConnection = false): void => {
        // Until its body has ended, the connection is this request's alone and closes with it. The Agent counts it until
        // then, and would keep a request that took the slot in its own queue, as resolveCut() says. The request tells
        // it and not the socket, whose `closed` is true before the Agent has heard of it.
        const closing = incoming === undefined || responded ? outgoing : undefined;
        if (!settle(closing?.closed === true ? undefined : closing)) return;
        // Destroying the socket stops a server that keeps writing, and a destroyed socket never returns to the pool.
        incoming?.destroy();
        outgoing?.destroy();
        refuse(failure, ofConnection);
      };
      /*
        How a stop by a signal is reported. A deadline on a request whose socket is still connecting (the lookup or
        the TCP connect never completed, as for a host whose packets are dropped) reached no server, so it is
        "unreachable", the caller's failures.unreachable naming the endpoint, when the transport was asked for it; on a connected
        socket, or on a request still waiting for a slot, it stays "timeout". Both runtimes set `connecting` from the
        connect() call until the TCP connect completes (measured on Node 24 and Bun 1.4.2); a TLS handshake that
        stalls after it is a timeout.
      */
      const stopped = (by: AbortSignal = signal): Error => {
        const socket = outgoing?.socket;
        const connecting = outgoing !== undefined && (socket === null || socket === undefined || socket.connecting);
        return unreachableEndpoint !== null && connecting && deadlineFired(by)
          ? failures.unreachable(unreachableEndpoint, Date.now() - queuedAt)
          : abortFailure(failures, by);
      };
      const failWith = (error: unknown): void =>
        fail(failureFrom(failures, error, signal, stopped, tls !== null, responded, refused), true);
      // Both runtimes set `secureConnecting` from the start of a TLS connection until its handshake is done, and write a
      // request only then (measured on Bun 1.5.0 and Node 24.24.0).
      const isUnsent = (): boolean => {
        const socket = outgoing?.socket as (Socket & { readonly secureConnecting?: boolean }) | null | undefined;
        return (
          incoming === undefined &&
          (socket === null || socket === undefined || socket.connecting || socket.secureConnecting === true)
        );
      };
      const onAbort = (): void => fail(isUnsent() ? asNeverSent(stopped()) : stopped());
      const onAbortUnsent = (): void => {
        if (isUnsent()) fail(asNeverSent(stopped(signalUntilSent!)));
      };
      const pending: Exchange<T> = {
        sent: (request, closes) => {
          outgoing = request;
          closesConnection = closes;
        },
        answered: (answer) => {
          incoming = answer;
          responded = true;
          // It stops nothing any more, and may outlive the reading of many answers.
          signalUntilSent?.removeEventListener("abort", onAbortUnsent);
        },
        ended: () => {
          responded = false;
        },
        handOver: (value, failed) => {
          refuse = failed;
          connection = incoming!.socket;
          connection.once("close", onConnectionClose);
          resolve(value);
        },
        resolve: (value, closes = false) => {
          const socket =
            outgoing !== undefined && (closes || closesConnection || bodyMayBeUnread(outgoing, incoming))
              ? outgoing.socket
              : null;
          const closing = socket ?? undefined;
          if (!settle(closing)) return false;
          // The socket and not the request: Node's request, once written and answered, leaves its socket to the pool.
          closing?.destroy();
          resolve(value);
          return true;
        },
        resolveCut: (value, closing) => {
          if (!settle(closing)) return false;
          resolve(value);
          return true;
        },
        fail,
        failWith,
        settled: () => settled,
      };
      const start = (): void => {
        started = true;
        sending += 1;
        // The stop that ended the request ahead, and so freed this slot, may be this one's too, and its own listener is
        // told of it only after this: it fails here then, and nothing of it is sent.
        if (signal.aborted) onAbort();
        else if (signalUntilSent?.aborted) onAbortUnsent();
        else begin(pending);
      };
      active.add(fail);
      signal.addEventListener("abort", onAbort, { once: true });
      signalUntilSent?.addEventListener("abort", onAbortUnsent, { once: true });
      if (sending < maxSockets) start();
      else waiting.push(start);
    });

  return {
    agent,
    send,
    failures,
    isClosed: () => closed,
    queue,
    close() {
      closed = true;
      for (const stop of [...active]) stop(failures.failure("aborted", CLOSED));
      agent.destroy();
    },
  };
}

/** What both factories read from their options once every check has passed, and the settings of their core. */
export interface TransportConnection<A> {
  readonly address: A;
  /** The Host of every request where the connection states its authority; undefined where it is the origin's. */
  readonly authorityHost: string | undefined;
  readonly connectionHeaders: Readonly<Record<string, string>>;
  readonly requestHeaderNames: ReadonlySet<string>;
  readonly coreSettings: CoreSettings;
}

export interface ConnectionRules {
  /** A deadline before the socket connected is kind "unreachable"; the text factory sets it when its caller asks. */
  readonly reportsUnreachable: boolean;
  /** The connection's headers as checked: lowerCased for the text factory, checkedConnectionHeaders for the byte one. */
  readonly headersOf: (headers: Readonly<Record<string, string>>) => Readonly<Record<string, string>>;
}

/**
 * The Host of a stated authority, written as a client that dials that server writes it, without the scheme's own port;
 * read once, so a getter cannot answer another than was checked.
 */
function authorityHostOf(
  failures: TransportFailures,
  scheme: HttpOrigin["scheme"],
  stated: unknown,
): string | undefined {
  if (stated === undefined) return undefined;
  const refusal = (): Error => failures.refusal(INVALID_AUTHORITY);
  if (typeof stated !== "object" || stated === null) throw refusal();
  const { host, port } = stated as { readonly host?: unknown; readonly port?: unknown };
  if (typeof port !== "number") throw refusal();
  return originHost(httpOrigin(scheme, host, port, refusal), refusal);
}

/**
 * The checks both factories run when a transport is built, in this order, and the settings of the core they then share.
 * `address` reads the origin once the guard has passed it: the text factory's origin string and Host, the byte
 * factory's hostname, origin string and Host. Nothing is built here: each factory builds its core from `coreSettings`
 * once its own checks have passed too, so the byte factory checks its response-header selection before this and its
 * signer after it, and a refused selection or signer builds no Agent.
 */
export function connectionOf<A>(
  options: TransportConnectionOptions,
  address: (origin: HttpOrigin) => A,
  { reportsUnreachable, headersOf }: ConnectionRules,
): TransportConnection<A> {
  const { origin, tls, maxSockets } = options;
  const failures = failuresOf(options.failures);
  if (!isPositiveInteger(maxSockets)) throw failures.refusal(INVALID_MAX_SOCKETS);
  if ((origin.scheme === "https") !== (tls !== null)) throw failures.refusal(SCHEME_MISMATCH);
  // Stated, never defaulted: material whose verification is not a boolean or whose identity is empty is refused here,
  // before the lookup source and before any Agent, so the outcome never rests on a runtime's default.
  if (
    tls !== null &&
    (typeof tls.rejectUnauthorized !== "boolean" || typeof tls.identity !== "string" || tls.identity === "")
  ) {
    throw failures.refusal(TLS_UNSTATED);
  }
  const authorityHost = authorityHostOf(failures, origin.scheme, options.authority);
  // The source is asked once, with the origin's host, here: after the socket bound and the scheme and TLS checks, and
  // before the address, the headers and the signer. A refusal it throws, as for a blocked literal that never reaches a
  // lookup, leaves the factory as thrown and builds nothing. A missing source, or one that answers neither a lookup nor
  // null, is refused by name, so no connection dials unguarded by omission; null states the runtime's own resolver.
  if (typeof options.lookup !== "function") throw failures.refusal(LOOKUP_UNSTATED);
  const lookup: unknown = options.lookup(origin.host);
  if (lookup !== null && typeof lookup !== "function") throw failures.refusal(LOOKUP_UNANSWERED);
  const addressed = address(origin);
  const connectionHeaders = headersOf(options.headers);
  const requestHeaderNames = requestHeaderNamesOf(failures, options.requestHeaderNames, connectionHeaders);
  // The URL's hostname keeps an IPv6 literal's brackets; the port is written even when it is the scheme's default.
  const unreachableEndpoint = reportsUnreachable
    ? `${new URL(endpointUrl(origin, "/", failures.refusal)).hostname}:${origin.port}`
    : null;
  // An address is never a server name.
  const originServerName = origin.host.startsWith("[") || isIPv4(origin.host) ? "" : origin.host;
  const coreSettings: CoreSettings = {
    tls,
    maxSockets,
    idleSocketMs: options.idleSocketMs,
    lookup: lookup as LookupFunction | null,
    unreachableEndpoint,
    originServerName: authorityHost === undefined ? undefined : originServerName,
    failures,
  };
  return { address: addressed, authorityHost, connectionHeaders, requestHeaderNames, coreSettings };
}

/**
 * The refusals every request meets first, in this order: a closed transport, then a signal already aborted, either of
 * them, since nothing was sent. It reads only the core's failures and whether it is closed, so a transport with no core,
 * as the memory byte transport of `@libredb/provider-sdk/testing`, admits by the same rule.
 */
export function admit(
  core: Pick<TransportCore, "failures" | "isClosed">,
  { signal, signalUntilSent }: RequestSignals,
): void {
  const { failures } = core;
  if (core.isClosed()) throw failures.failure("aborted", CLOSED);
  // An already-aborted signal never fires "abort" again, and node:http would send the request regardless.
  if (signal.aborted) throw asNeverSent(abortFailure(failures, signal));
  if (signalUntilSent?.aborted) throw asNeverSent(abortFailure(failures, signalUntilSent));
}

/**
 * What one request writes: node:http's options without the Agent, which is always the core's, and its body; and
 * whether its connection is closed once it is answered.
 */
export interface Prepared {
  readonly options: Omit<RequestOptions, "agent">;
  readonly body?: string | Buffer;
  readonly closesConnection: boolean;
}

/**
 * Writes one request on the core's Agent, once its socket slot is free. `prepare` runs inside the same try as the
 * write, so whatever throws there or in node:http fails this request alone and frees its slot. `answered` is handed the
 * answer, its status and the request that carried it once the answer's own errors are wired to the exchange.
 *
 * A 101 that announces an upgrade fails the request at once as a network failure and its socket is destroyed, on
 * every transport. node:http hands a 101 that carries Connection: upgrade and an Upgrade header to the request's
 * `upgrade` event, never to the response callback, so without the listener the request never settles: it holds its
 * slot until its deadline and is reported as a timeout. Any other 101 reaches the response callback, where the byte
 * transport, and the text transport built with `refusesUpgrade`, refuse it by its status.
 *
 * Bytes a server writes past the end of its answer fail nothing: the answer is whole. Where they are read before the
 * answer's `end`, both runtimes raise the parser's error on the request with the answer already `complete` and destroy
 * the socket (measured on Bun 1.5.0 and Node 24.24.0, on a Ceph Object Gateway that writes a second body after an
 * error's, under the Content-Length of the first), so the `end` settles the request and the bytes are no part of
 * another answer.
 *
 * Bytes that arrive after the `end` may be read as the next request's answer. The runtime's Agent destroys a free socket
 * that receives any (Node from 24.17.0 and 26.3.1) and looks for unread ones as a request takes it (from 24.22.1 and
 * 26.12.1), and Bun 1.5.0 does both. These checks are the runtime's own and best effort, a transport cannot rely on
 * them, and none can tell bytes that arrive once the next request is written from its answer. So a request whose server
 * is known to write such bytes is sent with `closesConnection`.
 */
export function dispatch<T>(
  core: TransportCore,
  pending: Exchange<T>,
  prepare: () => Prepared,
  answered: (answer: IncomingMessage, status: number, outgoing: ClientRequest) => void,
): void {
  const { failures } = core;
  try {
    const { options, body, closesConnection } = prepare();
    let received: IncomingMessage | undefined;
    const outgoing = core.send({ ...options, agent: core.agent }, (answer) => {
      received = answer;
      pending.answered(answer);
      answer.on("error", pending.failWith);
      // Set on every answer a ClientRequest receives; the type is shared with server-side requests.
      answered(answer, answer.statusCode ?? 0, outgoing);
    });
    pending.sent(outgoing, closesConnection);
    outgoing.on("error", (error) => {
      if (received?.complete !== true) pending.failWith(error);
    });
    outgoing.on("upgrade", (_answer: IncomingMessage, socket: Socket) => {
      // The switched socket is handed over and no longer the request's, so destroying the request leaves it open.
      socket.destroy();
      pending.fail(failures.failure("network", SWITCHED_PROTOCOLS));
    });
    // The lookup is called as the request is made, before the exchange holds it: one that cancelled this request or
    // closed the transport has settled it already, and nothing is sent.
    if (pending.settled()) outgoing.destroy();
    else outgoing.end(body);
  } catch (error) {
    // node:http refuses some requests by throwing before anything is sent: a header value with a line feed.
    pending.failWith(error);
  }
}

/**
 * The shared refusal's message for a 3xx answer to `requestUrl`, or null for any other status. The refusal reads a
 * fetch-shaped status and Location, so the adapter hands it those two; the message names only the target's origin.
 */
export function redirectRefusal(answer: IncomingMessage, status: number, requestUrl: string): string | null {
  return redirectSentence(status, answer.headers.location ?? null, requestUrl);
}
