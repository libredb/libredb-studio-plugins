/**
 * What `neverSent` of `@libredb/provider-sdk/net` says of a request its signal stopped, on the text and on the byte
 * transport, in this Bun process and in a Node child, and that `signalUntilSent` of either stops a request at each of the
 * moments that is true of, and at no later one. Each case stops one request at a moment that a listener or the
 * lookup gives, never a timer, and answers beside it whether the listener saw the request: one that is said to be never
 * sent must not have been seen.
 *
 * `runCase` runs from its text in the child, so it names nothing outside itself but `deps`. Every listener binds
 * 127.0.0.1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import tcp from "node:net";
import { join } from "node:path";
import {
  createByteTransport,
  createTextTransport,
  httpOrigin,
  type LookupSource,
  neverSent,
} from "@libredb/provider-sdk/net";
import { boundedChild } from "../helpers/node-child";
import { makeNetTlsMaterial, type TlsPair } from "../helpers/tls-material";

interface Deps {
  readonly createByteTransport: typeof createByteTransport;
  readonly createTextTransport: typeof createTextTransport;
  readonly httpOrigin: typeof httpOrigin;
  readonly neverSent: typeof neverSent;
  readonly http: typeof http;
  readonly https: typeof https;
  readonly tcp: typeof tcp;
}

/** By case: what `neverSent` said of the failure, or that there was none, and whether the request reached the listener. */
type Report = Readonly<Record<string, { readonly neverSent: boolean | "answered"; readonly seen: boolean }>>;

/**
 * `given` is the transport's name and the pair of the TLS listener, as JSON. With "until sent" after the name, the
 * stop of each case is the request's `signalUntilSent`.
 */
async function runCase(deps: Deps, given: string): Promise<Report> {
  const { createByteTransport, createTextTransport, httpOrigin, neverSent, http, https, tcp } = deps;
  const { name, pair } = JSON.parse(given) as { name: string; pair: TlsPair };
  const failures = {
    refusal: (message: string) => new Error(message),
    failure: (_kind: string, message: string) => new Error(message),
    unreachable: (endpoint: string) => new Error(`unreachable ${endpoint}`),
  };
  const untilSent = name.endsWith("until sent");
  const seen: string[] = [];
  // Ends the answer of the last request to `/held` or `/begun`.
  let endAnswer = (): void => {};
  let arrived = Promise.withResolvers<void>();
  // `/held` is never answered, `/begun` is answered up to the middle of its body, any other path at once.
  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    seen.push(request.url ?? "");
    if (request.url === "/begun") {
      response.writeHead(200, { "content-length": "4" });
      response.write("ab");
    } else if (request.url !== "/held") response.end("ok");
    endAnswer = () => response.end("cd");
    arrived.resolve();
  };
  const server = http.createServer(answer);
  const tlsServer = https.createServer(pair, answer);
  // Takes a TLS client's first bytes and never answers them.
  const handshake = Promise.withResolvers<void>();
  const silent = tcp.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", () => handshake.resolve());
  });
  const listen = (listener: { listen(port: number, host: string, done: () => void): unknown; address(): unknown }) =>
    new Promise<number>((resolve) => {
      listener.listen(0, "127.0.0.1", () => resolve((listener.address() as { port: number }).port));
    });
  const [port, tlsPort, silentPort] = [await listen(server), await listen(tlsServer), await listen(silent)];
  type Answer = (error: null, address: unknown, family?: number) => void;
  const answerLookup = (options: { all?: boolean }, callback: Answer): void => {
    if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  type Lookup = (hostname: string, options: { all?: boolean }, callback: Answer) => void;
  const at = (lookup: Lookup, securePort?: number) => {
    const scheme = securePort === undefined ? "http" : "https";
    const options = {
      origin: httpOrigin(scheme, "db.test", securePort ?? port, (message) => new Error(message)),
      tls: securePort === undefined ? null : { rejectUnauthorized: false, identity: "db.test" },
      maxSockets: 1,
      headers: {},
      lookup: (() => lookup) as unknown as LookupSource,
      failures,
    };
    const never = new AbortController().signal;
    const stoppedBy = (signal: AbortSignal) => (untilSent ? { signal: never, signalUntilSent: signal } : { signal });
    if (name.startsWith("text")) {
      const transport = createTextTransport(options);
      const url = (path: string) => `${scheme}://db.test:${securePort ?? port}${path}`;
      return {
        close: () => transport.close(),
        send: (path: string, signal: AbortSignal = never): Promise<unknown> =>
          transport.request({
            method: "GET",
            url: url(path),
            ...stoppedBy(signal),
            maxResponseBytes: 1024,
          }),
      };
    }
    const transport = createByteTransport(options);
    return {
      close: () => transport.close(),
      send: (path: string, signal: AbortSignal = never): Promise<unknown> =>
        transport.request({ method: "GET", target: { path, query: "" }, ...stoppedBy(signal), maxResponseBytes: 1024 }),
    };
  };
  const direct: Lookup = (_hostname, options, callback) => answerLookup(options, callback);
  const report: Record<string, { neverSent: boolean | "answered"; seen: boolean }> = {};
  const told = async (what: string, path: string, sending: Promise<unknown>): Promise<void> => {
    try {
      await sending;
      report[what] = { neverSent: "answered", seen: seen.includes(path) };
    } catch (error) {
      report[what] = { neverSent: neverSent(error), seen: seen.includes(path) };
    }
  };

  const early = at(direct);
  await told("aborted before it was asked for", "/early", early.send("/early", AbortSignal.abort()));
  early.close();

  const queued = at(direct);
  const holder = queued.send("/held").catch(() => {});
  await arrived.promise;
  const waits = new AbortController();
  const waiting = told("waits for a socket", "/queued", queued.send("/queued", waits.signal));
  waits.abort();
  await waiting;
  queued.close();
  await holder;

  // The request is handed its socket, which looks up and connects, a turn after the lookup was asked.
  const socketGiven = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const asked = Promise.withResolvers<void>();
  const looking = at(() => asked.resolve());
  const looks = new AbortController();
  const lookedUp = told("waits for its lookup", "/lookup", looking.send("/lookup", looks.signal));
  await asked.promise;
  await socketGiven();
  looks.abort();
  await lookedUp;
  looking.close();

  const connects = new AbortController();
  const connecting = at((_hostname, options, callback) => {
    void socketGiven().then(() => {
      answerLookup(options, callback);
      connects.abort();
    });
  });
  await told("connects", "/connect", connecting.send("/connect", connects.signal));
  connecting.close();

  // The lookup is called as the request is made. The request behind it shows what had reached the listener.
  const stops = new AbortController();
  const stopping = at((_hostname, options, callback) => {
    stops.abort();
    answerLookup(options, callback);
  });
  await told("stopped by its own lookup", "/stopped", stopping.send("/stopped", stops.signal));
  await stopping.send("/behind");
  report["stopped by its own lookup"] = {
    neverSent: report["stopped by its own lookup"]!.neverSent,
    seen: seen.includes("/stopped"),
  };
  stopping.close();

  const secure = at(direct, silentPort);
  const shakes = new AbortController();
  const shaking = told("shakes hands over TLS", "/tls", secure.send("/tls", shakes.signal));
  await handshake.promise;
  shakes.abort();
  await shaking;
  secure.close();

  for (const [what, path, securePort] of [
    ["sent and not answered", "/held", undefined],
    ["sent over TLS and not answered", "/held", tlsPort],
    ["answered up to the middle of its body", "/begun", undefined],
  ] as const) {
    seen.length = 0;
    arrived = Promise.withResolvers<void>();
    const transport = at(direct, securePort);
    const stop = new AbortController();
    const sending = told(what, path, transport.send(path, stop.signal));
    // oxlint-disable-next-line no-await-in-loop -- one request after the other, on the one listener.
    await arrived.promise;
    stop.abort();
    if (untilSent) endAnswer();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await sending;
    transport.close();
  }

  // On a kept connection the socket is there at once; the request behind it shows what had reached the listener.
  const kept = at(direct);
  await kept.send("/first");
  const stop = new AbortController();
  const second = told("stopped as it takes a kept connection", "/kept", kept.send("/kept", stop.signal));
  stop.abort();
  await second;
  await kept.send("/last");
  report["stopped as it takes a kept connection"] = {
    neverSent: report["stopped as it takes a kept connection"]!.neverSent,
    seen: seen.includes("/kept"),
  };
  kept.close();

  const failing = at((_hostname, _options, callback) => (callback as (error: unknown) => void)(new Error("refused")));
  await told("failed by its lookup and not by its signal", "/refused", failing.send("/refused"));
  failing.close();

  for (const listener of [server, tlsServer]) {
    listener.closeAllConnections();
    listener.close();
  }
  silent.close();
  return report;
}

const UNSENT = { neverSent: true, seen: false };
const SENT = { neverSent: false, seen: true };
const ANSWERED: Report[string] = { neverSent: "answered", seen: true };

const child = boundedChild({
  label: "never-sent",
  imports: [
    {
      from: join(import.meta.dir, "../../src/net/index.ts"),
      names: ["createByteTransport", "createTextTransport", "httpOrigin", "neverSent"],
    },
    { from: "node:http", defaultAs: "http" },
    { from: "node:https", defaultAs: "https" },
    { from: "node:net", defaultAs: "tcp" },
  ],
  runCase,
  heapLimitMiB: 256,
  timeoutMs: 20_000,
});

let pair: TlsPair;

beforeAll(async () => {
  pair = makeNetTlsMaterial().byName;
  await child.build();
}, 30_000);

afterAll(() => child.remove());

const IN_BUN = { createByteTransport, createTextTransport, httpOrigin, neverSent, http, https, tcp };

describe.each([
  ["this Bun process", (given: string) => runCase(IN_BUN, given)],
  ["a Node child", (given: string) => child.run<Report>(given)],
] as const)("in %s", (_runtime, run) => {
  test.each<[string, string, Report[string]]>([
    ["the text transport tells a request that never left from one that did", "text", SENT],
    ["the bytes transport tells a request that never left from one that did", "bytes", SENT],
    [
      "a signal until a text request is sent stops one that never left, and one that did is answered",
      "text until sent",
      ANSWERED,
    ],
    [
      "a signal until a bytes request is sent stops one that never left, and one that did is answered",
      "bytes until sent",
      ANSWERED,
    ],
  ])(
    "%s",
    async (_what, name, sent) => {
      const { "stopped as it takes a kept connection": kept, ...report } = await run(JSON.stringify({ name, pair }));
      expect(report).toEqual({
        "aborted before it was asked for": UNSENT,
        "waits for a socket": UNSENT,
        "waits for its lookup": UNSENT,
        connects: UNSENT,
        "stopped by its own lookup": UNSENT,
        "shakes hands over TLS": UNSENT,
        "sent and not answered": sent,
        "sent over TLS and not answered": sent,
        "answered up to the middle of its body": sent,
        // Where it is not known, the request counts as sent.
        "failed by its lookup and not by its signal": { neverSent: false, seen: false },
      });
      // The runtimes give a kept connection to its request at different moments, and neither may say too much.
      expect(kept).not.toEqual({ neverSent: true, seen: true });
      if (sent === ANSWERED) expect([UNSENT, ANSWERED]).toContainEqual(kept!);
    },
    25_000,
  );
});

test("a text request that is stopped until it was sent is told as never sent, and no other value is", async () => {
  const transport = createTextTransport({
    origin: httpOrigin("http", "db.test", 1, (message) => new Error(message)),
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () => () => {},
    failures: {
      refusal: (message) => new Error(message),
      failure: (_kind, message) => new Error(message),
      unreachable: (endpoint) => new Error(endpoint),
    },
  });
  const send = (signalUntilSent?: AbortSignal) =>
    transport
      .request({
        method: "GET",
        url: "http://db.test:1/",
        signal: new AbortController().signal,
        maxResponseBytes: 1024,
        ...(signalUntilSent === undefined ? {} : { signalUntilSent }),
      })
      .catch((error: unknown) => error);
  const first = send();
  const stop = new AbortController();
  const second = send(stop.signal);
  stop.abort();
  expect(neverSent(await second)).toBe(true);
  expect(neverSent(await send(AbortSignal.abort()))).toBe(true);
  transport.close();
  // The close of the transport is no stop by the request's own signal.
  expect(neverSent(await first)).toBe(false);
  for (const value of [undefined, null, "cancelled", new Error("cancelled")]) expect(neverSent(value)).toBe(false);
});

test("a failure that takes no mark is still the request's, and counts as one that may have been sent", async () => {
  const frozen = Object.freeze(new Error("stopped"));
  const looks = Promise.withResolvers<void>();
  const transport = createTextTransport({
    origin: httpOrigin("http", "db.test", 1, (message) => new Error(message)),
    tls: null,
    maxSockets: 1,
    headers: {},
    // It never answers.
    lookup: (() => () => looks.resolve()) as unknown as LookupSource,
    failures: { refusal: () => frozen, failure: () => frozen, unreachable: () => frozen },
  });
  const stop = new AbortController();
  const failed = transport
    .request({ method: "GET", url: "http://db.test:1/", signal: stop.signal, maxResponseBytes: 1024 })
    .catch((error: unknown) => error);
  await looks.promise;
  stop.abort();
  expect(await failed).toBe(frozen);
  expect(neverSent(frozen)).toBe(false);
  transport.close();
});
