/**
 * The requests of `@libredb/provider-sdk/net`, text and bytes, on the runtimes production runs: in a Bun child, and in
 * one Node child per binary that NODE_TRANSPORT_NODES lists, split on the path delimiter, or else the `node` on PATH,
 * each once with NODE_USE_ENV_PROXY=1 and once without it, so CI's image Node runs the same cases.
 *
 * Every child starts with HTTP_PROXY, HTTPS_PROXY, ALL_PROXY and their lower-case forms naming a recording listener.
 * After its cases each child sends one control request through the global agent: where the runtime's global agent
 * reads the variables (Bun, and Node with NODE_USE_ENV_PROXY=1), the listener must see exactly that request, which
 * proves the variables were live. No request the transport made may reach the listener in any child.
 *
 * Each child runs one bundle that Bun.build({ target: "node" }) makes of the SDK's net source around the text of
 * `runCases`, since Node loads neither TypeScript nor a bun:test file. A child is bounded by a timeout on its spawn,
 * and a Node child by `--max-old-space-size`, so a regression that hangs or grows fails within seconds. Every listener
 * binds 127.0.0.1 and the certificates name other hosts only, which holds alike on Linux, macOS and Windows.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as dns from "node:dns";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as http from "node:http";
import type { LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  AnswerParts,
  createByteTransport,
  createTextTransport,
  endpointUrl,
  httpOrigin,
  TransportAuthority,
} from "@libredb/provider-sdk/net";
import {
  closeAll,
  earlyListener,
  httpListener,
  httpsListener,
  jsonAnswer,
  largeAnswer,
  type Listener,
  type ProxyListener,
  proxyListener,
  type RawListener,
  rawListener,
  trailingListener,
} from "../helpers/net-fixtures";
import { ADDRESS_IDENTITY, makeNetTlsMaterial, NAME_IDENTITY } from "../helpers/tls-material";

interface Deps {
  readonly createByteTransport: typeof createByteTransport;
  readonly createTextTransport: typeof createTextTransport;
  readonly httpOrigin: typeof httpOrigin;
  readonly endpointUrl: typeof endpointUrl;
  readonly http: typeof http;
  readonly dns: typeof dns;
}

interface Plan {
  readonly plain: number;
  readonly text: number;
  readonly bytes: number;
  readonly switching: number;
  readonly excess: number;
  readonly excessRefused: number;
  readonly excessCut: number;
  readonly badChunk: number;
  readonly writes: number;
  readonly dropping: number;
  readonly early: number;
  /** The listeners of a large answer: its size, and the port of each by whether it speaks TLS. */
  readonly large: { readonly size: number; readonly plain: number; readonly tls: number };
  /** A listener that closes the connection behind each answer. */
  readonly closing: number;
  /** A listener by name whose first answer is followed by more bytes, and whether it speaks TLS. */
  readonly trailing: readonly (readonly [name: string, port: number, tls: boolean])[];
  readonly byName: number;
  readonly byAddress: number;
  readonly ca: string;
  readonly otherCa: string;
  readonly nameIdentity: string;
  readonly addressIdentity: string;
}

interface Outcome {
  readonly ok: boolean;
  readonly status?: number;
  readonly kind?: string;
  readonly message?: string;
}

interface Report {
  readonly runtime: string;
  readonly plain: readonly Outcome[];
  readonly plainLookups: number;
  readonly refusalSameObject: readonly boolean[];
  readonly resolverFailure: Outcome & { readonly syscall?: string; readonly sameObject: boolean };
  readonly tls: Readonly<Record<string, Outcome>>;
  readonly textPost: Outcome & { readonly headers?: Readonly<Record<string, string | null>> };
  /** By body size, a POST answered before its body was read, then the GET after it on a transport of one socket. */
  readonly textEarly: Readonly<Record<string, readonly Outcome[]>>;
  /** The text, or the failure, of two answers in a row, each with bytes past its Content-Length. */
  readonly textExcess: readonly string[];
  /** What an answer read in parts held back and gave, over plaintext and TLS, and how a stopped and a cut one ended. */
  readonly parts: Readonly<Record<"plain" | "tls", PartsReport> & Record<"stopped" | "cut", LateReport>>;
  /** By what was done with an answer read in parts after its connection closed, the request after it on that socket. */
  readonly afterLate: Readonly<Record<string, Outcome>>;
  /** The sockets opened for an answer that was closed unread and a request cancelled right after it, on one socket. */
  readonly closedDials: number;
  /** By transport, listener and delay: what a request sent with `closesConnection` and the one after it answered. */
  readonly trailing: Readonly<Record<string, readonly string[]>>;
  readonly bytes: ByteReport;
  readonly globalAgentCalls: { readonly duringCases: number; readonly withControl: number };
  readonly control: number;
}

/** An answer read in parts: whether its server waited while nobody read, and the bytes it gave. */
interface PartsReport {
  readonly serverWaited: boolean;
  readonly received: number;
}

/** An answer read in parts that had ended before its first read: the text it still gave, and what ended it. */
interface LateReport {
  readonly came: string;
  readonly end: Outcome;
}

/** What the byte transport's cases saw: an answer's status, bytes, cut and headers, or a failure's kind. */
interface ByteOutcome {
  readonly ok: boolean;
  readonly status?: number;
  readonly bytes?: string;
  readonly truncated?: boolean;
  readonly headers?: readonly (readonly [string, string])[];
  readonly kind?: string;
  readonly redirectStatus?: number;
}

interface ByteReport {
  readonly outcomes: Readonly<Record<string, ByteOutcome>>;
  readonly refusalSameObject: boolean;
  readonly signedHosts: readonly string[];
  /** The paths signed for a refused PUT whose answer had bytes past its end, and for a GET cancelled right after it. */
  readonly signedAfterExcess: readonly string[];
}

/** The cases, run from their text in the child: it names nothing outside itself but `deps`. */
async function runCases(deps: Deps, plan: Plan): Promise<Report> {
  const { createByteTransport, createTextTransport, httpOrigin, endpointUrl, http, dns } = deps;
  const failures = {
    refusal: (message: string) => Object.assign(new Error(message), { kind: "refusal" }),
    failure: (kind: string, message: string) => Object.assign(new Error(message), { kind }),
    unreachable: (endpoint: string) => Object.assign(new Error(`unreachable ${endpoint}`), { kind: "unreachable" }),
  };
  const refusal = failures.refusal;
  const runtime =
    typeof (globalThis as { Bun?: { version: string } }).Bun === "undefined"
      ? `node ${process.version}`
      : `bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`;
  const agent = http.globalAgent as http.Agent & { addRequest(...args: unknown[]): void };
  const original = agent.addRequest;
  let globalCalls = 0;
  agent.addRequest = function (...args: unknown[]) {
    globalCalls += 1;
    return original.apply(this, args);
  };
  const lookups: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the lookup is handed to node:net, whose overloads a case cannot name.
  const loopback: any = (hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    lookups.push(hostname);
    if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  const outcome = async (pending: Promise<{ status: number }>): Promise<Outcome> => {
    try {
      return { ok: true, status: (await pending).status };
    } catch (error) {
      return { ok: false, kind: (error as { kind?: string }).kind, message: (error as Error).message };
    }
  };
  const get = (url: string) => ({
    method: "GET" as const,
    url,
    signal: AbortSignal.timeout(10_000),
    maxResponseBytes: 65_536,
  });

  const plainOrigin = httpOrigin("http", "db.test", plan.plain, refusal);
  const plainTransport = createTextTransport({
    origin: plainOrigin,
    tls: null,
    maxSockets: 2,
    headers: {},
    lookup: () => loopback,
    failures,
  });
  const plain = [
    await outcome(plainTransport.request(get(endpointUrl(plainOrigin, "/first", refusal)))),
    await outcome(plainTransport.request(get(endpointUrl(plainOrigin, "/second", refusal)))),
  ];
  plainTransport.close();
  const plainLookups = lookups.length;

  const refused = new Error("the egress service refused this destination");
  const refusingTransport = createTextTransport({
    origin: plainOrigin,
    tls: null,
    maxSockets: 2,
    headers: {},
    lookup: () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
      ((_hostname: string, _options: unknown, callback: (error: Error) => void) => callback(refused)) as any,
    failures,
  });
  const refusalSameObject: boolean[] = [];
  for (const pathname of ["/refused-1", "/refused-2"]) {
    try {
      await refusingTransport.request(get(endpointUrl(plainOrigin, pathname, refusal)));
      refusalSameObject.push(false);
    } catch (error) {
      refusalSameObject.push(error === refused);
    }
  }
  refusingTransport.close();

  // A guarded transport whose guard asks the runtime's own resolver for a name that never resolves (RFC 2606): the
  // resolver's error is told apart by its syscall, so it is a network failure of the caller's factory, not the request's
  // error by reference. The guard refuses any answer, so a resolver that answered anyway would show as a refusal.
  let resolverError: unknown;
  const guardRefusal = new Error("the guard refused this destination");
  const invalidOrigin = httpOrigin("http", "no-such-host.invalid", plan.plain, refusal);
  const guardedTransport = createTextTransport({
    origin: invalidOrigin,
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () =>
      ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) =>
        dns.lookup(hostname, options, (error) => {
          resolverError = error;
          callback(error ?? guardRefusal);
        })) as unknown as LookupFunction,
    failures,
  });
  let resolverFailure: Report["resolverFailure"];
  try {
    const answer = await guardedTransport.request(get(endpointUrl(invalidOrigin, "/invalid", refusal)));
    resolverFailure = { ok: true, status: answer.status, sameObject: false };
  } catch (error) {
    resolverFailure = {
      ok: false,
      kind: (error as { kind?: string }).kind,
      message: (error as Error).message,
      syscall: (resolverError as { syscall?: string } | null | undefined)?.syscall,
      sameObject: error === resolverError,
    };
  }
  guardedTransport.close();

  const tlsCase = async (
    port: number,
    ca: string,
    identity: string,
    pathname: string,
    authority?: TransportAuthority,
  ): Promise<Outcome> => {
    // The local forward of a tunnel: the address dialled is 127.0.0.1, which neither certificate names.
    const origin = httpOrigin("https", "127.0.0.1", port, refusal);
    const transport = createTextTransport({
      origin,
      authority,
      tls: { rejectUnauthorized: true, ca: Buffer.from(ca), identity },
      maxSockets: 1,
      headers: {},
      lookup: () => loopback,
      failures,
    });
    const result = await outcome(transport.request(get(endpointUrl(origin, pathname, refusal))));
    transport.close();
    return result;
  };
  const tls = {
    "a trusted certificate for the stated name": await tlsCase(plan.byName, plan.ca, plan.nameIdentity, "/name"),
    "a certificate the trust does not hold": await tlsCase(plan.byName, plan.otherCa, plan.nameIdentity, "/untrusted"),
    "a certificate for another name": await tlsCase(plan.byName, plan.ca, "other.test", "/other-name"),
    "a trusted certificate for the stated address": await tlsCase(
      plan.byAddress,
      plan.ca,
      plan.addressIdentity,
      "/address",
    ),
    "the stated name beside an authority": await tlsCase(plan.byName, plan.ca, plan.nameIdentity, "/name-authority", {
      host: "authority.test",
      port: 9443,
    }),
    "the stated address beside an authority": await tlsCase(
      plan.byAddress,
      plan.ca,
      plan.addressIdentity,
      "/address-authority",
      { host: "authority.test", port: 9443 },
    ),
  };

  // A text body under its stated content type, answered with a named header repeated in two spellings.
  const textOrigin = httpOrigin("http", "db.test", plan.text, refusal);
  const textTransport = createTextTransport({
    origin: textOrigin,
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () => loopback,
    failures,
    responseHeaderNames: ["x-clickhouse-summary", "x-absent"],
  });
  let textPost: Report["textPost"];
  try {
    const answer = await textTransport.request({
      method: "POST",
      url: endpointUrl(textOrigin, "/text", refusal),
      textBody: { contentType: "text/plain; charset=utf-8", text: "SELECT '\u00e7a\u011f'" },
      signal: AbortSignal.timeout(10_000),
      maxResponseBytes: 65_536,
    });
    textPost = { ok: true, status: answer.status, headers: answer.headers };
  } catch (error) {
    textPost = { ok: false, kind: (error as { kind?: string }).kind, message: (error as Error).message };
  }
  textTransport.close();
  const textExcess: string[] = [];
  const excessOrigin = httpOrigin("http", "db.test", plan.excess, refusal);
  const textExcessTransport = createTextTransport({
    origin: excessOrigin,
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () => loopback,
    failures,
  });
  for (let index = 0; index < 2; index++) {
    try {
      textExcess.push((await textExcessTransport.request(get(endpointUrl(excessOrigin, "/excess", refusal)))).text);
    } catch (error) {
      textExcess.push(`failed: ${(error as Error).message}`);
    }
  }
  textExcessTransport.close();
  // The first fits the socket buffers, so it counts as written though no server read it; the second is larger.
  const unreadBodies = [
    ["1 KiB", 1024],
    ["32 MiB", 32 * 1024 * 1024],
  ] as const;
  const textEarly: Record<string, readonly Outcome[]> = {};
  const earlyOrigin = httpOrigin("http", "db.test", plan.early, refusal);
  for (const [size, length] of unreadBodies) {
    const earlyText = createTextTransport({
      origin: earlyOrigin,
      tls: null,
      maxSockets: 1,
      headers: {},
      lookup: () => loopback,
      failures,
    });
    const early = get(endpointUrl(earlyOrigin, "/early", refusal));
    textEarly[size] = [
      await outcome(earlyText.request({ ...early, method: "POST", body: "x".repeat(length) })),
      await outcome(earlyText.request(get(early.url))),
    ];
    earlyText.close();
  }

  // An answer read in parts. After its first part nobody reads for ten rounds of 5 ms in which the server writes no more,
  // which is longer than a pooled socket may sit idle here: the bound is a free socket's, and this one is in use.
  const largeInParts = async (port: number, secure: boolean): Promise<PartsReport> => {
    const origin = httpOrigin(secure ? "https" : "http", "db.test", port, refusal);
    const transport = createTextTransport({
      origin,
      tls: secure ? { rejectUnauthorized: true, ca: Buffer.from(plan.ca), identity: plan.nameIdentity } : null,
      maxSockets: 2,
      headers: {},
      lookup: () => loopback,
      failures,
      idleSocketMs: 20,
    });
    const at = (path: string) => get(endpointUrl(origin, path, refusal));
    const written = async (): Promise<number> => Number((await transport.request(at("/written"))).text);
    const answer = await transport.requestInParts(at("/large"));
    let received = (await answer.read())?.length ?? 0;
    let seen = await written();
    for (let still = 0; still < 10;) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const now = await written();
      still = now === seen ? still + 1 : 0;
      seen = now;
    }
    for (let part = await answer.read(); part !== null; part = await answer.read()) received += part.length;
    transport.close();
    return { serverWaited: seen < plan.large.size / 2, received };
  };
  // Nobody reads the answer at `path` before it has ended: by `stop`, or by the server, which is known once the one
  // socket has come free for the next request. Then it is read a part at a time to its end.
  const readLate = async (port: number, path: string, stop?: AbortController): Promise<LateReport> => {
    const origin = httpOrigin("http", "db.test", port, refusal);
    const transport = createTextTransport({
      origin,
      tls: null,
      maxSockets: 1,
      headers: {},
      lookup: () => loopback,
      failures,
    });
    const request = get(endpointUrl(origin, path, refusal));
    const answer = await transport.requestInParts({ ...request, signal: stop?.signal ?? request.signal });
    if (stop === undefined) await outcome(transport.request(request));
    else stop.abort();
    let came = "";
    const readToEnd = async () => {
      for (let part = await answer.read(); part !== null; part = await answer.read()) came += part.toString("latin1");
      return answer;
    };
    const end = await outcome(readToEnd());
    transport.close();
    return { came, end };
  };
  const parts = {
    plain: await largeInParts(plan.large.plain, false),
    tls: await largeInParts(plan.large.tls, true),
    stopped: await readLate(plan.large.plain, "/large", new AbortController()),
    cut: await readLate(plan.excessCut, "/cut"),
  };

  // Fifty milliseconds are more than the close behind an answer takes; were it later, the answer would only be read earlier.
  const afterLate = async (use: (answer: AnswerParts) => unknown, closesConnection?: true): Promise<Outcome> => {
    const origin = httpOrigin("http", "db.test", plan.closing, refusal);
    const transport = createTextTransport({
      origin,
      tls: null,
      maxSockets: 1,
      headers: {},
      lookup: () => loopback,
      failures,
    });
    const url = endpointUrl(origin, "/", refusal);
    const answer = await transport.requestInParts({ ...get(url), ...(closesConnection ? { closesConnection } : {}) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await use(answer);
    const next = await outcome(transport.request({ ...get(url), signal: AbortSignal.timeout(2000) }));
    transport.close();
    return next;
  };
  const dialsOfClosed = async (): Promise<number> => {
    let dials = 0;
    const counted = ((hostname, options, callback) => {
      dials += 1;
      loopback(hostname, options, callback);
    }) as LookupFunction;
    const origin = httpOrigin("http", "db.test", plan.large.plain, refusal);
    const transport = createTextTransport({
      origin,
      tls: null,
      maxSockets: 1,
      headers: {},
      lookup: () => counted,
      failures,
    });
    const request = get(endpointUrl(origin, "/large", refusal));
    (await transport.requestInParts(request)).close();
    const stop = new AbortController();
    const cancelled = outcome(transport.requestInParts({ ...request, signal: stop.signal }));
    stop.abort();
    await cancelled;
    // A socket for the cancelled request would be opened once the first one has closed.
    await new Promise((resolve) => setTimeout(resolve, 50));
    transport.close();
    return dials;
  };
  const late = {
    closed: await afterLate((answer) => answer.close()),
    read: await afterLate((answer) => answer.rest(100), true),
  };

  // The byte transport: HEAD, a ranged GET, the cap, a cut, a redirect, a 101, bytes past the Content-Length, a lookup's refusal and the signer's Host.
  const byteOutcome = async (
    pending: Promise<{
      status: number;
      bytes: Buffer;
      truncated: boolean;
      headers: readonly (readonly [string, string])[];
    }>,
  ): Promise<ByteOutcome> => {
    try {
      const answer = await pending;
      return {
        ok: true,
        status: answer.status,
        bytes: answer.bytes.toString("latin1"),
        truncated: answer.truncated,
        headers: answer.headers,
      };
    } catch (error) {
      const detail = (error as { detail?: { redirect?: { status: number } } }).detail;
      return {
        ok: false,
        kind: (error as { kind?: string }).kind,
        ...(detail?.redirect === undefined ? {} : { redirectStatus: detail.redirect.status }),
      };
    }
  };
  const byteFailures = {
    ...failures,
    failure: (kind: string, message: string, detail?: unknown) => Object.assign(new Error(message), { kind, detail }),
  };
  const signedHosts: string[] = [];
  const bytesOrigin = httpOrigin("http", "db.test", plan.bytes, refusal);
  const byteTransport = createByteTransport({
    origin: bytesOrigin,
    tls: null,
    maxSockets: 1,
    headers: {},
    requestHeaderNames: ["range"],
    responseHeaders: { names: ["content-range"] },
    signer: {
      headerNames: ["authorization"],
      sign: (input) => {
        signedHosts.push(input.host);
        return { authorization: "signed" };
      },
    },
    lookup: () => loopback,
    failures: byteFailures,
  });
  const byteGet = (path: string, more: Record<string, unknown> = {}) => ({
    method: "GET" as const,
    target: { path, query: "" },
    signal: AbortSignal.timeout(10_000),
    maxResponseBytes: 8,
    ...more,
  });
  const outcomes: Record<string, ByteOutcome> = {
    head: await byteOutcome(byteTransport.request({ ...byteGet("/head"), method: "HEAD" })),
    range: await byteOutcome(byteTransport.request(byteGet("/range", { headers: { range: "bytes=2-5" } }))),
    big: await byteOutcome(byteTransport.request(byteGet("/big"))),
    cut: await byteOutcome(byteTransport.request(byteGet("/cut", { truncateAt: 4 }))),
    moved: await byteOutcome(byteTransport.request(byteGet("/moved"))),
  };
  byteTransport.close();
  const switchingTransport = createByteTransport({
    origin: httpOrigin("http", "db.test", plan.switching, refusal),
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () => loopback,
    failures: byteFailures,
  });
  outcomes.switched = await byteOutcome(switchingTransport.request(byteGet("/switch")));
  switchingTransport.close();
  for (const [name, port, more] of [
    ["excess", plan.excess, {}],
    ["excessCut", plan.excessCut, {}],
    // An answer the parser refused before its end is no answer, not even where the bytes the caller wanted are there.
    ["badChunk", plan.badChunk, { truncateAt: 2 }],
  ] as const) {
    const excessTransport = createByteTransport({
      origin: httpOrigin("http", "db.test", port, refusal),
      tls: null,
      maxSockets: 1,
      headers: {},
      lookup: () => loopback,
      failures: byteFailures,
    });
    outcomes[name] = await byteOutcome(excessTransport.request(byteGet("/excess", more)));
    // The slot is free again, and the bytes past the answer, read before its end, are no part of the next one.
    outcomes[`${name}Again`] = await byteOutcome(excessTransport.request(byteGet("/excess", more)));
    excessTransport.close();
  }
  const writingTransport = (port: number) =>
    createByteTransport({
      origin: httpOrigin("http", "db.test", port, refusal),
      tls: null,
      maxSockets: 1,
      writeMethods: ["PUT", "POST", "DELETE"],
      headers: {},
      lookup: () => loopback,
      failures: byteFailures,
    });
  const writes = writingTransport(plan.writes);
  outcomes.put = await byteOutcome(
    writes.request({
      ...byteGet("/put"),
      method: "PUT",
      body: { bytes: Uint8Array.from([0, 13, 10, 128, 255]), contentType: "application/xml" },
    }),
  );
  outcomes.putNothing = await byteOutcome(writes.request({ ...byteGet("/put-nothing"), method: "PUT" }));
  outcomes.posted = await byteOutcome(
    writes.request({
      ...byteGet("/post"),
      method: "POST",
      body: { bytes: Uint8Array.from([255, 0, 10]), contentType: "application/xml" },
    }),
  );
  // A type with no bytes: how an upload in parts begins, stating the type of an object that has none yet.
  outcomes.postedType = await byteOutcome(
    writes.request({
      ...byteGet("/post-type"),
      method: "POST",
      body: { bytes: new Uint8Array(0), contentType: "image/png" },
    }),
  );
  // Bytes of no stated type: neither runtime may add one of its own.
  for (const method of ["PUT", "POST"] as const) {
    outcomes[`untyped${method}`] = await byteOutcome(
      writes.request({ ...byteGet("/untyped"), method, body: { bytes: new Uint8Array([7, 0]) } }),
    );
  }
  outcomes.postedNothing = await byteOutcome(writes.request({ ...byteGet("/post-nothing"), method: "POST" }));
  outcomes.deleted = await byteOutcome(writes.request({ ...byteGet("/delete"), method: "DELETE" }));
  writes.close();
  // The server drops a kept-open connection after it read the write, where a client could send it again on a new one.
  const dropping = writingTransport(plan.dropping);
  outcomes.kept = await byteOutcome(dropping.request(byteGet("/kept")));
  outcomes.dropped = await byteOutcome(dropping.request({ ...byteGet("/dropped"), method: "DELETE" }));
  outcomes.keptAgain = await byteOutcome(dropping.request(byteGet("/kept-again")));
  outcomes.droppedPost = await byteOutcome(
    dropping.request({
      ...byteGet("/dropped-post"),
      method: "POST",
      body: { bytes: Uint8Array.from([80, 65, 82, 84]), contentType: "application/xml" },
    }),
  );
  dropping.close();
  for (const [size, length] of unreadBodies) {
    const early = writingTransport(plan.early);
    outcomes[`early ${size}`] = await byteOutcome(
      early.request({
        ...byteGet("/early"),
        method: "PUT",
        body: { bytes: new Uint8Array(length), contentType: "application/octet-stream" },
      }),
    );
    outcomes[`early ${size}, again`] = await byteOutcome(early.request(byteGet("/after")));
    early.close();
  }
  // Bytes past a refusal's end make the runtime close the socket itself, and the slot is free again all the same.
  const refusedWithExcess = writingTransport(plan.excess);
  for (const name of ["excessPut", "excessPutAgain"]) {
    outcomes[name] = await byteOutcome(
      refusedWithExcess.request({ ...byteGet("/excess"), method: "PUT", body: { bytes: new Uint8Array(1024) } }),
    );
  }
  refusedWithExcess.close();
  const signedAfterExcess: string[] = [];
  const signedWithExcess = createByteTransport({
    origin: httpOrigin("http", "db.test", plan.excessRefused, refusal),
    tls: null,
    maxSockets: 1,
    writeMethods: ["PUT"],
    headers: {},
    signer: {
      headerNames: ["authorization"],
      sign: ({ path }) => {
        signedAfterExcess.push(path);
        return { authorization: "signed" };
      },
    },
    lookup: () => loopback,
    failures: byteFailures,
  });
  outcomes.excessSigned = await byteOutcome(
    signedWithExcess.request({ ...byteGet("/refused"), method: "PUT", body: { bytes: new Uint8Array(1024) } }),
  );
  const stop = new AbortController();
  const cancelled = byteOutcome(signedWithExcess.request(byteGet("/cancelled", { signal: stop.signal })));
  stop.abort();
  outcomes.excessCancelled = await cancelled;
  // Once this one is answered, a connection dialled for the cancelled request has reached the listener too.
  outcomes.excessNext = await byteOutcome(signedWithExcess.request(byteGet("/next")));
  signedWithExcess.close();
  const refusingBytes = createByteTransport({
    origin: bytesOrigin,
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
      ((_hostname: string, _options: unknown, callback: (error: Error) => void) => callback(refused)) as any,
    failures: byteFailures,
  });
  let byteRefusalSameObject = false;
  try {
    await refusingBytes.request(byteGet("/refused"));
  } catch (error) {
    byteRefusalSameObject = error === refused;
  }
  refusingBytes.close();
  const bytes = { outcomes, refusalSameObject: byteRefusalSameObject, signedHosts, signedAfterExcess };

  // Bytes that come once the answer has ended, on a connection the next request would take at once.
  const trailing: Record<string, readonly string[]> = {};
  const answered = async (pending: Promise<string>): Promise<string> => {
    try {
      return await pending;
    } catch (error) {
      return `failed: ${(error as Error).message}`;
    }
  };
  const trailed = async (name: string, port: number, secure: boolean, delay: number): Promise<void> => {
    const shared = {
      origin: httpOrigin(secure ? "https" : "http", plan.nameIdentity, port, refusal),
      tls: secure ? { rejectUnauthorized: true, ca: Buffer.from(plan.ca), identity: plan.nameIdentity } : null,
      maxSockets: 1,
      headers: {},
      lookup: () => loopback,
      failures: byteFailures,
    };
    const last = { closesConnection: true };
    const texts = createTextTransport(shared);
    const textOf = async (path: string, more = {}) =>
      (await texts.request({ ...get(endpointUrl(shared.origin, path, refusal)), ...more })).text;
    trailing[`text, ${name}, ${delay} ms`] = [
      await answered(textOf(`/then-extra/${delay}`, last)),
      await answered(textOf("/next")),
    ];
    texts.close();
    const read = createByteTransport(shared);
    const bytesOf = async (path: string, more = {}) =>
      (await read.request(byteGet(path, more))).bytes.toString("latin1");
    trailing[`bytes, ${name}, ${delay} ms`] = [
      await answered(bytesOf(`/then-extra/${delay}`, last)),
      await answered(bytesOf("/next")),
    ];
    read.close();
  };
  await Promise.all(
    plan.trailing.flatMap(([name, port, secure]) => [1, 30].map((delay) => trailed(name, port, secure, delay))),
  );

  const duringCases = globalCalls;
  const control = await new Promise<number>((resolve) => {
    http
      .get({ hostname: "127.0.0.1", port: plan.plain, path: "/control" }, (answer) => {
        answer.resume();
        answer.on("end", () => resolve(answer.statusCode ?? 0));
      })
      .on("error", () => resolve(-1));
  });
  agent.addRequest = original;
  return {
    runtime,
    plain,
    plainLookups,
    refusalSameObject,
    resolverFailure,
    tls,
    textPost,
    textExcess,
    textEarly,
    parts,
    afterLate: late,
    closedDials: await dialsOfClosed(),
    trailing,
    bytes,
    globalAgentCalls: { duringCases, withControl: globalCalls },
    control,
  };
}

const NET_SOURCE = join(import.meta.dir, "../../src/net/index.ts");
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"];
const CHILD_TIMEOUT_MS = 60_000;
const NODE_HEAP_MIB = 256;
/** More than the sockets and the buffers of both sides hold, so a server that is not read from has to wait. */
const LARGE_BYTES = 64 * 1024 * 1024;

const dir = mkdtempSync(join(tmpdir(), "provider-sdk-net-runtimes-"));
const at = (file: string) => join(dir, file);
let proxy: ProxyListener;
let plain: Listener;
let text: RawListener;
let bytes: Listener;
let switching: RawListener;
let excess: RawListener;
let excessRefused: RawListener;
let excessCut: RawListener;
let badChunk: RawListener;
let writes: RawListener;
let dropping: Listener;
let early: Listener;
let large: Listener;
let largeTls: Listener;
let closing: RawListener;
let byName: Listener;
let byAddress: Listener;

beforeAll(async () => {
  const material = makeNetTlsMaterial();
  proxy = await proxyListener();
  plain = await httpListener(jsonAnswer(200, "{}"));
  text = await rawListener(() => ({
    bytes: Buffer.from(
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n" +
        'X-ClickHouse-Summary: {"read_rows":"1"}\r\nx-clickhouse-summary: {"written_rows":"2"}\r\n\r\nok',
    ),
    end: true,
  }));
  bytes = await httpListener((request, response) => {
    if (request.url === "/moved") {
      response.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
      response.end();
    } else if (request.url === "/range") {
      response.writeHead(206, { "content-range": `${request.headers.range ?? "none"}/10`, "content-length": "4" });
      response.end("cdef");
    } else if (request.url === "/head") {
      response.writeHead(200, { "content-length": "1000" });
      response.end();
    } else {
      response.writeHead(200, { "content-length": "10" });
      response.end("0123456789");
    }
  });
  switching = await rawListener(() => ({
    bytes: Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"),
    end: false,
  }));
  // Ceph writes the body of some error answers twice under a Content-Length of one.
  const answeredTwice = () => ({
    bytes: Buffer.from("HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\nConnection: Keep-Alive\r\n\r\n<a/><a/>"),
    end: false,
  });
  excess = await rawListener(answeredTwice);
  excessRefused = await rawListener(answeredTwice);
  excessCut = await rawListener(() => ({
    bytes: Buffer.from("HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\nConnection: Keep-Alive\r\n\r\n<a"),
    end: true,
  }));
  badChunk = await rawListener(() => ({
    bytes: Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n<a/>\r\nZZ\r\n"),
    end: false,
  }));
  writes = await rawListener(() => ({
    bytes: Buffer.from("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"),
    end: true,
  }));
  dropping = await httpListener((request, response) => {
    if (request.method === "GET") response.end();
    else response.destroy();
  });
  closing = await rawListener(() => ({
    bytes: Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n<a/>"),
    end: true,
  }));
  large = await httpListener(largeAnswer(LARGE_BYTES));
  largeTls = await httpsListener(material.byName, largeAnswer(LARGE_BYTES));
  early = await earlyListener(() => Buffer.from("HTTP/1.1 403 Forbidden\r\nContent-Length: 6\r\n\r\ndenied"));
  const anotherAnswer = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nextra");
  const noAnswer = Buffer.from("<a/>");
  const trailing = [
    ["a whole answer", (await trailingListener(anotherAnswer)).port, false],
    ["no answer", (await trailingListener(noAnswer)).port, false],
    ["a whole answer over TLS", (await trailingListener(anotherAnswer, material.byName)).port, true],
    ["no answer over TLS", (await trailingListener(noAnswer, material.byName)).port, true],
  ] as const;
  byName = await httpsListener(material.byName, jsonAnswer(200, "{}"));
  byAddress = await httpsListener(material.byAddress, jsonAnswer(200, "{}"));
  const plan: Plan = {
    plain: plain.port,
    text: text.port,
    bytes: bytes.port,
    switching: switching.port,
    excess: excess.port,
    excessRefused: excessRefused.port,
    excessCut: excessCut.port,
    badChunk: badChunk.port,
    writes: writes.port,
    dropping: dropping.port,
    early: early.port,
    large: { size: LARGE_BYTES, plain: large.port, tls: largeTls.port },
    closing: closing.port,
    trailing,
    byName: byName.port,
    byAddress: byAddress.port,
    ca: material.ca,
    otherCa: material.otherCa,
    nameIdentity: NAME_IDENTITY,
    addressIdentity: ADDRESS_IDENTITY,
  };
  writeFileSync(at("plan.json"), JSON.stringify(plan));
  writeFileSync(
    at("child.ts"),
    [
      'import dns from "node:dns";',
      'import http from "node:http";',
      'import { readFileSync } from "node:fs";',
      `import { createByteTransport, createTextTransport, endpointUrl, httpOrigin } from ${JSON.stringify(NET_SOURCE)};`,
      `const runCases = ${runCases.toString()};`,
      'const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));',
      "const report = await runCases({ createByteTransport, createTextTransport, endpointUrl, httpOrigin, http, dns }, plan);",
      'process.stdout.write(JSON.stringify(report) + "\\n");',
      "process.exit(0);",
      "",
    ].join("\n"),
  );
  const build = await Bun.build({ entrypoints: [at("child.ts")], target: "node", format: "esm", outdir: dir });
  if (!build.success) throw new Error(`Bun.build could not bundle the child: ${build.logs.join("\n")}`);
}, 60_000);

afterAll(async () => {
  await closeAll();
  rmSync(dir, { recursive: true, force: true });
});

/** The parent's environment without any proxy variable, then every proxy variable in both cases naming the listener. */
function childEnvironment(useEnvProxy: boolean): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !PROXY_VARIABLES.includes(name.toUpperCase())) environment[name] = value;
  }
  const address = `http://127.0.0.1:${proxy.port}`;
  return {
    ...environment,
    HTTP_PROXY: address,
    HTTPS_PROXY: address,
    ALL_PROXY: address,
    http_proxy: address,
    https_proxy: address,
    all_proxy: address,
    ...(useEnvProxy ? { NODE_USE_ENV_PROXY: "1" } : {}),
  };
}

interface ChildRun {
  readonly report: Report;
  /** Where this child's entries start in the proxy's and each listener's records. */
  readonly from: {
    readonly proxy: number;
    readonly plain: number;
    readonly text: number;
    readonly bytes: number;
    readonly writes: number;
    readonly dropping: number;
    readonly excessRefused: number;
    readonly byName: number;
    readonly byAddress: number;
  };
}

async function runChild(binary: string, useEnvProxy: boolean): Promise<ChildRun> {
  const from = {
    proxy: proxy.requests.length,
    plain: plain.seen.length,
    text: text.requests.length,
    bytes: bytes.seen.length,
    writes: writes.requests.length,
    dropping: dropping.seen.length,
    excessRefused: excessRefused.accepted(),
    byName: byName.seen.length,
    byAddress: byAddress.seen.length,
  };
  const args =
    binary === process.execPath
      ? [binary, at("child.js"), at("plan.json")]
      : [binary, `--max-old-space-size=${NODE_HEAP_MIB}`, at("child.js"), at("plan.json")];
  const child = Bun.spawn(args, {
    cwd: dir,
    env: childEnvironment(useEnvProxy),
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0 || child.signalCode !== null) {
    throw new Error(`The child ${binary} exited ${exitCode} (signal ${child.signalCode}): ${stderr}`);
  }
  const line = stdout.trim().split("\n").at(-1);
  if (line === undefined || line === "") throw new Error(`The child ${binary} printed nothing: ${stderr}`);
  return { report: JSON.parse(line) as Report, from };
}

/** The runtime string a child of `binary` must report: Bun's own version, or what the Node binary prints. */
function expectedRuntime(binary: string): string {
  if (binary === process.execPath) return `bun ${Bun.version}`;
  const printed = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (printed.exitCode !== 0) throw new Error(`${binary} --version exited ${printed.exitCode}`);
  return `node ${printed.stdout.toString().trim()}`;
}

/** The Node binaries NODE_TRANSPORT_NODES lists, or the node on PATH; an empty list or no node fails by name. */
function nodeBinaries(): string[] {
  const listed = process.env.NODE_TRANSPORT_NODES;
  if (listed !== undefined) {
    const binaries = listed.split(delimiter).filter((entry) => entry !== "");
    if (binaries.length === 0) throw new Error("NODE_TRANSPORT_NODES is set and lists no Node binary");
    return binaries;
  }
  const onPath = Bun.which("node");
  if (onPath === null)
    throw new Error("No node on PATH: this file runs its cases under Node; install Node 24 or later");
  return [onPath];
}

/** Each child: its label, its binary, and whether its environment sets NODE_USE_ENV_PROXY=1. */
const RUNTIMES: ReadonlyArray<readonly [string, string, boolean]> = [
  ["a Bun child", process.execPath, true],
  ...nodeBinaries().flatMap((binary) => [
    [`a Node child with NODE_USE_ENV_PROXY=1, ${binary}`, binary, true] as const,
    [`a Node child without NODE_USE_ENV_PROXY, ${binary}`, binary, false] as const,
  ]),
];

const OK = { ok: true, status: 200 };
const TLS_FAILURE = /^The TLS connection failed \([A-Z][A-Z0-9_]*\)$/;
const NETWORK_FAILURE = /^The request failed before a complete response arrived \([A-Z][A-Z0-9_]*\)$/;

for (const [label, binary, useEnvProxy] of RUNTIMES) {
  describe(`in ${label}`, () => {
    let run: ChildRun | undefined;
    beforeAll(async () => {
      run = await runChild(binary, useEnvProxy);
    }, CHILD_TIMEOUT_MS + 10_000);

    test("the child ran on the runtime it was asked for", () => {
      expect(run?.report.runtime).toBe(expectedRuntime(binary));
    });

    test("no proxy variable carries a request, in either case, on Bun, on Node and on Node with NODE_USE_ENV_PROXY=1", () => {
      // The global agent reads the variables on Bun and on Node with NODE_USE_ENV_PROXY=1, so there the control must
      // reach the proxy, which proves the variables were live. Where the control goes on Node without the variable is
      // the runtime's own choice and is not asserted; the transport's requests reach their target directly everywhere.
      const live = binary === process.execPath || useEnvProxy;
      const control = `GET http://127.0.0.1:${plain.port}/control HTTP/1.1`;
      const proxied = proxy.requests.slice(run?.from.proxy);
      expect(proxied.filter((line) => line !== control)).toEqual([]);
      if (live) expect(proxied).toEqual([control]);
      expect(run?.report.globalAgentCalls).toEqual({ duringCases: 0, withControl: 1 });
      const reached = plain.seen.slice(run?.from.plain).map(({ url }) => url);
      expect(reached.filter((url) => url !== "/control")).toEqual(["/first", "/second"]);
    });

    test("on each runtime a refusal the lookup calls back with is the request's error by reference, and two requests cost one lookup", () => {
      expect(run?.report.plain).toEqual([OK, OK]);
      expect(run?.report.plainLookups).toBe(1);
      expect(run?.report.refusalSameObject).toEqual([true, true]);
    });

    test("on each runtime the resolver's own failure of a name that never resolves carries syscall getaddrinfo, and is a network failure, not the request's error by reference", () => {
      const failure = run?.report.resolverFailure;
      expect({
        ok: failure?.ok,
        kind: failure?.kind,
        syscall: failure?.syscall,
        sameObject: failure?.sameObject,
      }).toEqual({ ok: false, kind: "network", syscall: "getaddrinfo", sameObject: false });
      expect(failure?.message).toMatch(NETWORK_FAILURE);
    });

    test("on each runtime a text body is sent with its byte length and a named response header, repeated, is answered joined", () => {
      const sent = "SELECT '\u00e7a\u011f'";
      expect(run?.report.textPost).toEqual({
        ok: true,
        status: 200,
        headers: { "x-clickhouse-summary": '{"read_rows":"1"}, {"written_rows":"2"}', "x-absent": null },
      });
      const requests = text.requests.slice(run?.from.text);
      expect(requests.length).toBe(1);
      const lines = requests[0]?.lines.map((line) => line.toLowerCase()) ?? [];
      expect(lines[0]).toBe("post /text http/1.1");
      expect(lines).toContain("content-type: text/plain; charset=utf-8");
      expect(lines).toContain(`content-length: ${Buffer.byteLength(sent, "utf8")}`);
      expect(requests[0]?.body.toString("utf8")).toBe(sent);
    });

    test("the text transport takes an answer with bytes past its Content-Length as the answer it states", () => {
      expect(run?.report.textExcess).toEqual(["<a/>", "<a/>"]);
    });

    test("the text transport sends the next request after a POST refused before its body was read, whatever the body's size", () => {
      const refusedEarly = { ok: true, status: 403 };
      expect(run?.report.textEarly).toEqual({
        "1 KiB": [refusedEarly, refusedEarly],
        "32 MiB": [refusedEarly, refusedEarly],
      });
    });

    test("on each runtime a server waits with what nobody asked for, over plaintext and TLS, and the answer is read whole then", () => {
      const whole = { serverWaited: true, received: LARGE_BYTES };
      expect(run?.report.parts.plain).toEqual(whole);
      expect(run?.report.parts.tls).toEqual(whole);
    });

    test("on each runtime a cancel ends an answer read in parts at once, and a cut connection after what had come", () => {
      expect(run?.report.parts.stopped).toEqual({
        came: "",
        end: { ok: false, kind: "aborted", message: "The request was cancelled" },
      });
      expect(run?.report.parts.cut?.came).toBe("<a");
      expect(run?.report.parts.cut?.end.kind).toBe("network");
    });

    test("on each runtime an answer read in parts after its connection closed leaves its socket to the next request", () => {
      const answered = { ok: true, status: 200 };
      expect(run?.report.afterLate).toEqual({ closed: answered, read: answered });
    });

    test("on each runtime a request cancelled while the socket of a closed answer still closes opens none", () => {
      expect(run?.report.closedDials).toBe(1);
    });

    test("the bytes a server writes 1 ms and 30 ms after an answer are no part of the next one where its request closes the connection", () => {
      const names = ["a whole answer", "no answer", "a whole answer over TLS", "no answer over TLS"];
      const cases = names.flatMap((name) =>
        [1, 30].flatMap((delay) => [`text, ${name}, ${delay} ms`, `bytes, ${name}, ${delay} ms`]),
      );
      expect(run?.report.trailing).toEqual(Object.fromEntries(cases.map((name) => [name, ["good", "own"]])));
    });

    test("the byte transport's cases hold in each runtime: HEAD, a ranged GET, the cap, a cut, a redirect, a 101, bytes past the Content-Length, a write, an answer before the body was read, a lookup's refusal and the signer's Host", () => {
      const report = run?.report.bytes;
      // The body as long as its Content-Length says, whatever the server writes after it; a shorter one is a failure.
      const whole = { ok: true, status: 404, bytes: "<a/>", truncated: false, headers: [] };
      const written = { ok: true, status: 204, bytes: "", truncated: false, headers: [] };
      const refusedEarly = { ok: true, status: 403, bytes: "denied", truncated: false, headers: [] };
      expect(report?.outcomes).toEqual({
        head: { ok: true, status: 200, bytes: "", truncated: false, headers: [] },
        range: { ok: true, status: 206, bytes: "cdef", truncated: false, headers: [["content-range", "bytes=2-5/10"]] },
        big: { ok: false, kind: "too-large" },
        cut: { ok: true, status: 200, bytes: "0123", truncated: true, headers: [] },
        moved: { ok: false, kind: "redirect", redirectStatus: 302 },
        switched: { ok: false, kind: "network" },
        excess: whole,
        excessAgain: whole,
        excessCut: { ok: false, kind: "network" },
        excessCutAgain: { ok: false, kind: "network" },
        badChunk: { ok: false, kind: "network" },
        badChunkAgain: { ok: false, kind: "network" },
        put: written,
        putNothing: written,
        posted: written,
        postedType: written,
        untypedPUT: written,
        untypedPOST: written,
        postedNothing: written,
        deleted: written,
        kept: { ok: true, status: 200, bytes: "", truncated: false, headers: [] },
        dropped: { ok: false, kind: "network" },
        keptAgain: { ok: true, status: 200, bytes: "", truncated: false, headers: [] },
        droppedPost: { ok: false, kind: "network" },
        excessPut: whole,
        excessPutAgain: whole,
        excessSigned: whole,
        excessCancelled: { ok: false, kind: "aborted" },
        excessNext: whole,
        "early 1 KiB": refusedEarly,
        "early 1 KiB, again": refusedEarly,
        "early 32 MiB": refusedEarly,
        "early 32 MiB, again": refusedEarly,
      });
      expect(report?.refusalSameObject).toBe(true);
      // Signed once per request that was sent, each with the Host the listener read.
      const seen = bytes.seen.slice(run?.from.bytes);
      expect(seen.map(({ url }) => url)).toEqual(["/head", "/range", "/big", "/cut", "/moved"]);
      expect(report?.signedHosts).toEqual(seen.map(({ headers }) => headers.host ?? ""));
      expect(seen.every(({ headers }) => headers.authorization === "signed")).toBe(true);
    });

    test("on each runtime the slot of a refused write whose answer had bytes past its end is free only once its socket has closed, so a request cancelled before is never signed or dialled", () => {
      expect(run?.report.bytes.signedAfterExcess).toEqual(["/refused", "/next"]);
      expect(excessRefused.accepted() - (run?.from.excessRefused ?? 0)).toBe(2);
    });

    test("on each runtime a PUT and a POST write their bytes with their type and length, one of none and a DELETE frame no body, and none is chunked", () => {
      const framing = (lines: readonly string[]) =>
        lines.map((line) => line.toLowerCase()).filter((line) => /^(content-|transfer-)/.test(line));
      expect(
        writes.requests
          .slice(run?.from.writes)
          .map(({ lines, body }) => ({ request: lines[0], framing: framing(lines), body: [...body] })),
      ).toEqual([
        {
          request: "PUT /put HTTP/1.1",
          framing: ["content-type: application/xml", "content-length: 5"],
          body: [0, 13, 10, 128, 255],
        },
        { request: "PUT /put-nothing HTTP/1.1", framing: ["content-length: 0"], body: [] },
        {
          request: "POST /post HTTP/1.1",
          framing: ["content-type: application/xml", "content-length: 3"],
          body: [255, 0, 10],
        },
        {
          request: "POST /post-type HTTP/1.1",
          framing: ["content-type: image/png", "content-length: 0"],
          body: [],
        },
        { request: "PUT /untyped HTTP/1.1", framing: ["content-length: 2"], body: [7, 0] },
        { request: "POST /untyped HTTP/1.1", framing: ["content-length: 2"], body: [7, 0] },
        { request: "POST /post-nothing HTTP/1.1", framing: ["content-length: 0"], body: [] },
        { request: "DELETE /delete HTTP/1.1", framing: [], body: [] },
      ]);
    });

    test("on each runtime a write whose connection dropped is sent once, never again on a new connection", () => {
      expect(dropping.seen.slice(run?.from.dropping).map(({ method, url, body }) => [method, url, body])).toEqual([
        ["GET", "/kept", ""],
        ["DELETE", "/dropped", ""],
        ["GET", "/kept-again", ""],
        ["POST", "/dropped-post", "PART"],
      ]);
    });

    test("on each runtime a stated verification refuses an untrusted certificate and checks the stated identity, not the address dialled", () => {
      const tls = run?.report.tls ?? {};
      expect(tls["a trusted certificate for the stated name"]).toEqual(OK);
      expect(tls["a trusted certificate for the stated address"]).toEqual(OK);
      for (const name of ["a certificate the trust does not hold", "a certificate for another name"]) {
        expect({ name, ok: tls[name]?.ok, kind: tls[name]?.kind }).toEqual({ name, ok: false, kind: "tls" });
        expect(tls[name]?.message).toMatch(TLS_FAILURE);
      }
      const servername = (listener: Listener, from: number | undefined, url: string) =>
        listener.seen.slice(from).find((entry) => entry.url === url)?.servername;
      expect(servername(byName, run?.from.byName, "/name")).toBe(NAME_IDENTITY);
      expect(servername(byAddress, run?.from.byAddress, "/address")).toBe(false);
    });

    test("on each runtime a stated authority is the Host alone, and the server name stays the identity's", () => {
      const tls = run?.report.tls ?? {};
      expect(tls["the stated name beside an authority"]).toEqual(OK);
      expect(tls["the stated address beside an authority"]).toEqual(OK);
      const sent = (listener: Listener, from: number | undefined, url: string) => {
        const seen = listener.seen.slice(from).find((entry) => entry.url === url);
        return [seen?.headers.host, seen?.servername];
      };
      expect(sent(byName, run?.from.byName, "/name-authority")).toEqual(["authority.test:9443", NAME_IDENTITY]);
      expect(sent(byAddress, run?.from.byAddress, "/address-authority")).toEqual(["authority.test:9443", false]);
    });
  });
}
