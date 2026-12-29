/**
 * `requestInParts` of `createTextTransport`: an answer handed over once its head was checked, its body read from the
 * connection as the caller asks for it, called as a provider package calls it, against listeners on 127.0.0.1.
 *
 * The head is what `request` answers of it and is refused as `request` refuses it. The body stays on the connection:
 * the server waits with what nobody asked for, and the request keeps its socket until the body ended, the caller closed
 * it, or it failed, by its signal, by the server or by the transport's close. A failure is told to every read after it,
 * and to nobody where nobody reads. A request may carry a second signal that stops it only until it is sent, as `request`
 * takes one too.
 *
 * A test waits on a signal a listener gives (a request reaching it, a connection closing, a write refused), never on a
 * timer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { ServerResponse } from "node:http";
import type { LookupFunction } from "node:net";
import { CONNECTION_REUSE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import {
  type AnswerParts,
  createTextTransport,
  endpointUrl,
  type HttpOrigin,
  httpOrigin,
  type TextAnswerInParts,
  type TextRequestInParts,
  type TextTransport,
  type TextTransportOptions,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import { closeAll, httpListener, jsonAnswer, largeAnswer, type Listener, rawListener } from "../helpers/net-fixtures";

/** The caller's own refusal class, which no module of the SDK names. */
class CallerRefusal extends Error {}

/** The caller's own failure class: the kind, and the detail the SDK handed it. */
class CallerFailure extends Error {
  constructor(
    readonly kind: TransportFailureKind,
    message: string,
    readonly detail?: TransportFailureDetail,
  ) {
    super(message);
  }
}

const failures: TransportFailures = {
  refusal: (message) => new CallerRefusal(message),
  failure: (kind, message, detail) => new CallerFailure(kind, message, detail),
  unreachable: (endpoint) => new Error(`unreachable ${endpoint}`),
};

const HOST = "db.test";
const MIB = 1024 * 1024;

const lookup = ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
  if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
}) as unknown as LookupFunction;

function originOf(listener: Listener): HttpOrigin {
  return httpOrigin("http", HOST, listener.port, failures.refusal);
}

function options(origin: HttpOrigin, overrides: Partial<TextTransportOptions> = {}): TextTransportOptions {
  return { origin, tls: null, maxSockets: 1, headers: {}, lookup: () => lookup, failures, ...overrides };
}

function get(origin: HttpOrigin, path = "/", overrides: Partial<TextRequestInParts> = {}): TextRequestInParts {
  return {
    method: "GET",
    url: endpointUrl(origin, path, failures.refusal),
    signal: AbortSignal.timeout(20_000),
    ...overrides,
  };
}

/** What `pending` rejected with, awaited plainly. */
async function rejection(pending: Promise<unknown>): Promise<CallerFailure> {
  try {
    await pending;
  } catch (error) {
    return error as CallerFailure;
  }
  throw new Error("expected the call to fail");
}

/** A promise with its own settler. */
function signal<T = void>(): { readonly given: Promise<T>; readonly give: (value: T) => void } {
  let give!: (value: T) => void;
  const given = new Promise<T>((resolve) => {
    give = resolve;
  });
  return { given, give };
}

/** Twenty turns of the event loop: what the other side of a local connection did has arrived by then. */
async function turns(): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one turn after the other.
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** Every byte left of `answer`, as text, and the size of each part. */
async function allOf(answer: TextAnswerInParts): Promise<{ readonly text: string; readonly parts: number[] }> {
  const read: Buffer[] = [];
  for (let part = await answer.read(); part !== null; part = await answer.read()) read.push(part);
  return { text: Buffer.concat(read).toString("utf8"), parts: read.map(({ length }) => length) };
}

/** A listener that answers "/held" with a head and "one", the rest when the test writes it, and any other path whole. */
async function heldListener(): Promise<{ readonly listener: Listener; readonly held: Promise<ServerResponse> }> {
  const { given, give } = signal<ServerResponse>();
  const listener = await httpListener((request, response) => {
    if (request.url !== "/held") {
      jsonAnswer(200, `"${request.url}"`)(request, response, "");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain; charset=UTF-8", "x-summary": "early" });
    response.write("one");
    give(response);
  });
  return { listener, held: given };
}

afterEach(async () => {
  await closeAll();
});

describe("an answer read in parts", () => {
  test("it is handed over before its body ended, and its parts are answered as they come", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport({ ...options(origin), responseHeaderNames: ["x-summary", "x-other"] });
    const answer = await transport.requestInParts(get(origin, "/held"));
    expect({ status: answer.status, contentType: answer.contentType, retryAfter: answer.retryAfter }).toEqual({
      status: 200,
      contentType: "text/plain; charset=UTF-8",
      retryAfter: null,
    });
    expect(answer.headers).toEqual({ "x-summary": "early", "x-other": null });
    expect((await answer.read())?.toString()).toBe("one");
    const response = await held;
    const second = answer.read();
    response.write("two");
    expect((await second)?.toString()).toBe("two");
    response.end();
    expect(await answer.read()).toBeNull();
    expect(await answer.read()).toBeNull();
    answer.close();
    transport.close();
  });

  test("a transport that names no response header answers none", async () => {
    const listener = await httpListener(jsonAnswer(503, "busy", { "retry-after": "7" }));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin));
    expect([answer.status, answer.retryAfter, "headers" in answer]).toEqual([503, "7", false]);
    expect((await allOf(answer)).text).toBe("busy");
    transport.close();
  });

  test("the body of a POST is sent as request sends it", async () => {
    const listener = await httpListener((_request, response, body) => jsonAnswer(200, body)(_request, response, body));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const textBody = { contentType: "text/plain", text: "SELECT 'é'" };
    const answer = await transport.requestInParts(get(origin, "/", { method: "POST", textBody }));
    expect((await allOf(answer)).text).toBe("SELECT 'é'");
    transport.close();
  });

  test("the request keeps its socket until its body ended, and the next one then uses the same connection", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin, "/held"));
    let answered = false;
    const next = transport.request({ ...get(origin, "/next"), maxResponseBytes: 100 }).then(({ text }) => {
      answered = true;
      return text;
    });
    expect((await answer.read())?.toString()).toBe("one");
    const response = await held;
    const second = answer.read();
    response.write("two");
    await second;
    expect([answered, listener.seen.length]).toEqual([false, 1]);
    response.end();
    expect(await answer.read()).toBeNull();
    expect(await next).toBe('"/next"');
    expect(listener.accepted()).toBe(1);
    transport.close();
  });

  test("a server is made to wait with what nobody asked for", async () => {
    const size = 64 * MIB;
    const listener = await httpListener(largeAnswer(size));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin, { maxSockets: 2 }));
    const written = async (): Promise<number> =>
      Number((await transport.request({ ...get(origin, "/written"), maxResponseBytes: 100 })).text);
    const answer = await transport.requestInParts(get(origin, "/large"));
    let received = (await answer.read())?.length ?? 0;
    // Round trips on the other socket are the clock: the server waits once ten in a row saw the same number.
    let seen = await written();
    for (let still = 0; still < 10;) {
      const now = await written();
      still = now === seen ? still + 1 : 0;
      seen = now;
    }
    expect(seen).toBeLessThan(size / 2);
    for (let part = await answer.read(); part !== null; part = await answer.read()) received += part.length;
    expect([received, await written()]).toEqual([size, size]);
    transport.close();
  });
});

describe("the end of an answer read in parts", () => {
  test("closing it before its end closes its connection, and the next request opens a new one", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin, "/held"));
    const response = await held;
    const gone = signal();
    response.on("close", () => gone.give());
    answer.close();
    answer.close();
    await gone.given;
    expect((await transport.request({ ...get(origin, "/next"), maxResponseBytes: 100 })).text).toBe('"/next"');
    expect(listener.accepted()).toBe(2);
    transport.close();
  });

  test("a closed answer is read no more: a read waiting and every later one are told", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin, "/held"));
    await answer.read();
    const waiting = rejection(answer.read());
    answer.close();
    for (const failed of [await waiting, await rejection(answer.read())]) {
      expect([failed.kind, failed.message]).toEqual(["aborted", "The answer was closed, so no more of it is read"]);
    }
    transport.close();
  });

  test("one that read more than a connection is used again for closes its connection at its end", async () => {
    const listener = await httpListener((request, response) => {
      response.end(Buffer.alloc(request.url === "/large" ? 5 * MIB : 3 * MIB, 120));
    });
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const accepted: number[] = [];
    for (const path of ["/small", "/large", "/small", "/small"]) {
      const answer = await transport.requestInParts(get(origin, path));
      await allOf(answer);
      accepted.push(listener.accepted());
    }
    expect(accepted).toEqual([1, 1, 2, 2]);
    transport.close();
  });

  test("the rest of a body is one text, whether or not some of it was read", async () => {
    const listener = await httpListener(jsonAnswer(400, "Code: 62. é"));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const whole = await transport.requestInParts(get(origin));
    expect(await whole.rest(100)).toBe("Code: 62. é");
    const { listener: other, held } = await heldListener();
    const second = createTextTransport(options(originOf(other)));
    const answer = await second.requestInParts(get(originOf(other), "/held"));
    await answer.read();
    (await held).end("two");
    expect(await answer.rest(100)).toBe("two");
    expect(await answer.rest(100)).toBe("");
    transport.close();
    second.close();
  });

  test("a rest past its bound fails as an answer past maxResponseBytes does, and closes the connection", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const past = await rejection(transport.request({ ...get(origin, "/held"), maxResponseBytes: 2 }));
    const answer = await transport.requestInParts(get(origin, "/held"));
    const failed = await rejection(answer.rest(2));
    expect([failed.kind, failed.message]).toEqual([past.kind, past.message]);
    expect(failed.kind).toBe("too-large");
    expect(await rejection(answer.read())).toBe(failed);
    expect((await transport.requestInParts(get(origin, "/next"))).status).toBe(200);
    expect(listener.accepted()).toBe(3);
    transport.close();
  });

  test("a rest that comes in parts is read at exactly its bound, and refused a byte past it", async () => {
    const listener = await httpListener(async (_request, response) => {
      for (const byte of Buffer.from("0123456789")) {
        response.write(Buffer.of(byte));
        await turns();
      }
      response.end();
    });
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    expect(await (await transport.requestInParts(get(origin))).rest(10)).toBe("0123456789");
    const past = await rejection((await transport.requestInParts(get(origin))).rest(9));
    expect(past.kind).toBe("too-large");
    transport.close();
  });

  test("the rest is decoded as one text, wherever its characters were cut", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin, "/held"));
    const rest = answer.rest(100);
    const [first, second] = [Buffer.from("漢").subarray(0, 1), Buffer.from("漢").subarray(1)];
    const response = await held;
    response.write(first);
    await turns();
    response.end(second);
    expect(await rest).toBe("one漢");
    transport.close();
  });

  test("a read while another waits is refused, and the one that waits is answered", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin, "/held"));
    await answer.read();
    const waiting = answer.read();
    expect(await rejection(answer.read())).toBeInstanceOf(CallerRefusal);
    expect(await rejection(answer.rest(100))).toBeInstanceOf(CallerRefusal);
    (await held).end("two");
    expect(String(await waiting)).toBe("two");
    expect(await answer.read()).toBeNull();
    transport.close();
  });

  test("a bound that is no positive integer is refused, and nothing is read", async () => {
    const listener = await httpListener(jsonAnswer(200, "whole"));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin));
    expect(await rejection(answer.rest(0))).toBeInstanceOf(CallerRefusal);
    expect(await answer.rest(5)).toBe("whole");
    transport.close();
  });
});

describe("a failure while an answer is read in parts", () => {
  test("its signal ends it: a read waiting and every later one are told, and the connection is closed", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const stop = new AbortController();
    const answer = await transport.requestInParts(get(origin, "/held", { signal: stop.signal }));
    await answer.read();
    const gone = signal();
    (await held).on("close", () => gone.give());
    const waiting = rejection(answer.read());
    stop.abort();
    const failed = await waiting;
    expect(failed.kind).toBe("aborted");
    expect(await rejection(answer.read())).toBe(failed);
    await gone.given;
    answer.close();
    expect((await transport.request({ ...get(origin, "/next"), maxResponseBytes: 100 })).text).toBe('"/next"');
    transport.close();
  });

  test("a deadline that passes while nobody reads is told to the next read, whatever had come", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const deadline = AbortSignal.timeout(100);
    const answer = await transport.requestInParts(get(origin, "/held", { signal: deadline }));
    const gone = signal();
    (await held).on("close", () => gone.give());
    await gone.given;
    expect((await rejection(answer.read())).kind).toBe("timeout");
    transport.close();
  });

  test("a connection the server ends too early is a network failure, truncated, after the bytes that came", async () => {
    const listener = await rawListener(() => ({
      bytes: Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n012"),
      end: true,
    }));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin));
    const failed = await rejection(allOf(answer));
    expect([failed.kind, failed.detail?.truncated]).toEqual(["network", true]);
    transport.close();
  });

  /** An answer whose connection the server ended before the body's end, noticed here before anybody read of it. */
  async function cutUnread(): Promise<{ answer: AnswerParts; close: () => void }> {
    let answers = 0;
    const listener = await rawListener(() => {
      answers += 1;
      const body =
        answers === 1 ? "Transfer-Encoding: chunked\r\n\r\na\r\nlast words\r\n" : "Content-Length: 4\r\n\r\nnext";
      return { bytes: Buffer.from(`HTTP/1.1 200 OK\r\n${body}`), end: true };
    });
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin));
    // It has the only socket, so the next request is answered only once the cut was noticed here.
    expect((await transport.request({ ...get(origin), maxResponseBytes: 100 })).text).toBe("next");
    return { answer, close: () => transport.close() };
  }

  test("one that nobody read of yet answers the bytes that came first, and every read then is told", async () => {
    const { answer, close } = await cutUnread();
    expect(String(await answer.read())).toBe("last words");
    const failed = await rejection(answer.read());
    expect([failed.kind, failed.detail?.truncated]).toEqual(["network", true]);
    expect(await rejection(answer.read())).toBe(failed);
    close();
  });

  test("the bytes that came are answered no more once the answer was closed", async () => {
    const { answer, close } = await cutUnread();
    answer.close();
    expect((await rejection(answer.read())).kind).toBe("network");
    close();
  });

  test("the transport's close ends it", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const answer = await transport.requestInParts(get(origin, "/held"));
    await answer.read();
    const waiting = rejection(answer.read());
    transport.close();
    const failed = await waiting;
    expect([failed.kind, failed.message]).toEqual([
      "aborted",
      "The connection was closed, so the request did not complete",
    ]);
  });
});

describe("the socket of an answer read in parts", () => {
  test("it keeps no trace of the answers it brought", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const warnings: string[] = [];
    // The runtime warns of an eleventh listener for one event of a socket.
    const warned = ({ name }: Error) => warnings.push(name);
    process.on("warning", warned);
    try {
      for (let request = 0; request < 12; request++) {
        // oxlint-disable-next-line no-await-in-loop -- one request after the other, over one socket.
        await (await transport.requestInParts(get(origin, "/next"))).rest(100);
      }
      await turns();
    } finally {
      process.off("warning", warned);
    }
    expect([listener.accepted(), warnings]).toEqual([1, []]);
    transport.close();
  });

  test("it is left to no other request where its own closes the connection", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    for (const [path, closesConnection] of [
      ["/one", false],
      ["/two", true],
      ["/three", false],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other, over one socket.
      await (await transport.requestInParts(get(origin, path, { closesConnection }))).rest(100);
    }
    expect(listener.accepted()).toBe(2);
    transport.close();
  });

  test("it goes to the next in line, and never to one that the stop of its answer stopped too", async () => {
    const { listener, held } = await heldListener();
    const origin = originOf(listener);
    let dialled = 0;
    const counted: LookupFunction = (...asked) => {
      dialled += 1;
      lookup(...asked);
    };
    const transport = createTextTransport(options(origin, { lookup: () => counted }));
    const stop = new AbortController();
    const answer = await transport.requestInParts(get(origin, "/held", { signal: stop.signal }));
    const stopped = rejection(transport.requestInParts(get(origin, "/stopped", { signal: stop.signal })));
    const next = transport.requestInParts(get(origin, "/next"));
    await held;
    stop.abort();
    expect((await stopped).kind).toBe("aborted");
    expect((await allOf(await next)).text).toBe('"/next"');
    expect({ dialled, seen: listener.seen.map(({ url }) => url) }).toEqual({ dialled: 2, seen: ["/held", "/next"] });
    expect((await rejection(answer.read())).kind).toBe("aborted");
    transport.close();
  });
});

describe("an answer whose connection closed while it waited here", () => {
  /** The server closed the connection, and this side was told: that comes a few turns of the event loop later. */
  async function closedHere(byServer: Promise<void>): Promise<void> {
    await byServer;
    await turns();
  }

  /** The connection's one socket is free for the next request. */
  async function socketIsFree(transport: TextTransport, origin: HttpOrigin): Promise<void> {
    const next = { ...get(origin, "/next", { signal: AbortSignal.timeout(1000) }), maxResponseBytes: 100 };
    expect((await transport.request(next)).text).toBe('"/next"');
    transport.close();
  }

  test.each<[string, number, Partial<TextRequestInParts>, (answer: TextAnswerInParts) => unknown]>([
    ["one that is closed", 200, {}, (answer) => answer.close()],
    ["the refusal of a request with a body", 400, { method: "POST", body: "{}" }, (answer) => answer.rest(100)],
    ["one whose request closes its connection", 200, { closesConnection: true }, (answer) => answer.rest(100)],
  ])("%s then leaves its socket to the next request", async (_what, status, request, use) => {
    const listener = await httpListener(({ url }, response) => {
      response.writeHead(status, { connection: "close", "content-type": "application/json" });
      response.end(JSON.stringify(url));
    });
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const gone = listener.nextClose();
    const answer = await transport.requestInParts(get(origin, "/late", request));
    await closedHere(gone);
    await use(answer);
    await socketIsFree(transport, origin);
  });

  test("one that read more than a connection is kept for then leaves its socket to the next request", async () => {
    const size = CONNECTION_REUSE_MAX_BYTES + MIB;
    const { given: last, give } = signal<() => void>();
    const listener = await httpListener((request, response) => {
      if (request.url !== "/large") {
        jsonAnswer(200, `"${request.url}"`)(request, response, "");
        return;
      }
      response.writeHead(200, { connection: "close" });
      response.write(Buffer.alloc(size, "x"));
      give(() => response.end("last"));
    });
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const gone = listener.nextClose();
    const answer = await transport.requestInParts(get(origin, "/large"));
    for (let read = 0; read < size;) read += (await answer.read())!.length;
    (await last)();
    await closedHere(gone);
    expect(await answer.rest(100)).toBe("last");
    await socketIsFree(transport, origin);
  });
});

describe("what is refused of an answer read in parts", () => {
  test.each([
    ["a redirect", 302, { location: "http://other.test/" }, "redirect"],
    ["another encoding", 200, { "content-encoding": "gzip" }, "encoding"],
    ["a named header past its bound", 200, { "x-summary": "x".repeat(9000) }, "too-large"],
  ])("%s, as request refuses it", async (_what, status, headers, kind) => {
    const listener = await httpListener(jsonAnswer(status, "body", headers as Record<string, string>));
    const origin = originOf(listener);
    const transport = createTextTransport({ ...options(origin), responseHeaderNames: ["x-summary"] });
    const whole = await rejection(transport.request({ ...get(origin), maxResponseBytes: 100 }));
    const parts = await rejection(transport.requestInParts(get(origin)));
    expect([parts.kind, parts.message]).toEqual([whole.kind, whole.message]);
    expect(String(parts.kind)).toBe(kind);
    transport.close();
  });

  test("a request request refuses is refused before any socket", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const foreign = await rejection(transport.requestInParts({ ...get(origin), url: "http://other.test/" }));
    const method = await rejection(
      transport.requestInParts(get(origin, "/", { method: "PATCH" as unknown as TextRequestInParts["method"] })),
    );
    const aborted = await rejection(transport.requestInParts(get(origin, "/", { signal: AbortSignal.abort() })));
    expect([foreign, method].every((error) => error instanceof CallerRefusal)).toBe(true);
    expect(aborted.kind).toBe("aborted");
    expect(listener.accepted()).toBe(0);
    transport.close();
    expect((await rejection(transport.requestInParts(get(origin)))).kind).toBe("aborted");
  });

  test("a connection that cannot be opened fails the request itself", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    await closeAll();
    const transport = createTextTransport(options(origin));
    expect((await rejection(transport.requestInParts(get(origin)))).kind).toBe("network");
    transport.close();
  });
});

describe("a signal that holds until a request is sent", () => {
  test("one that waits for a socket is never sent, and the next in line is", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const holding = await transport.requestInParts(get(origin, "/held"));
    const [stop, deadline] = [new AbortController(), new AbortController()];
    const waiting = [
      transport.requestInParts(get(origin, "/parts", { signalUntilSent: stop.signal })),
      transport.request({ ...get(origin, "/whole", { signalUntilSent: deadline.signal }), maxResponseBytes: 100 }),
    ].map(rejection);
    const next = transport.request({ ...get(origin, "/next"), maxResponseBytes: 100 });

    stop.abort();
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));

    expect((await Promise.all(waiting)).map(({ kind }) => kind)).toEqual(["aborted", "timeout"]);
    holding.close();
    expect((await next).text).toBe('"/next"');
    expect(listener.seen.map(({ url }) => url)).toEqual(["/held", "/next"]);
    transport.close();
  });

  // A signal tells its own listeners first and the signals made of it after them, so which request learns of the stop
  // first differs.
  const orders: readonly (readonly [string, (stop: AbortSignal) => readonly [AbortSignal, AbortSignal]])[] = [
    ["one signal for both", (stop) => [stop, stop]],
    ["the request in line told last", (stop) => [stop, AbortSignal.any([stop])]],
    ["the request in line told first", (stop) => [AbortSignal.any([stop]), stop]],
  ];
  for (const [order, signalsOf] of orders) {
    test(`one is not sent on the socket of a request that the same stop ended, and the next in line is: ${order}`, async () => {
      const { listener, held } = await heldListener();
      const origin = originOf(listener);
      const transport = createTextTransport(options(origin));
      const stop = new AbortController();
      const [ahead, inLine] = signalsOf(stop.signal);
      const stopped = [get(origin, "/held", { signal: ahead }), get(origin, "/write", { signalUntilSent: inLine })].map(
        (request) => rejection(transport.request({ ...request, maxResponseBytes: 100 })),
      );
      const next = transport.request({ ...get(origin, "/next"), maxResponseBytes: 100 });
      await held;

      stop.abort();

      expect((await Promise.all(stopped)).map(({ kind }) => kind)).toEqual(["aborted", "aborted"]);
      expect((await next).text).toBe('"/next"');
      expect(listener.seen.map(({ url }) => url)).toEqual(["/held", "/next"]);
      transport.close();
    });
  }

  test("one that was sent goes on to its answer, whether or not it had waited", async () => {
    const answered: ServerResponse[] = [];
    const arrivals = [signal(), signal()];
    const listener = await httpListener((_request, response) => {
      answered.push(response);
      arrivals[answered.length - 1]!.give();
    });
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const stop = new AbortController();
    const requests = ["/first", "/second"].map((path) =>
      transport.request({ ...get(origin, path, { signalUntilSent: stop.signal }), maxResponseBytes: 100 }),
    );
    await arrivals[0]!.given;
    answered[0]!.end("one");
    expect((await requests[0]!).text).toBe("one");
    await arrivals[1]!.given;

    stop.abort();
    answered[1]!.end("two");

    expect((await requests[1]!).text).toBe("two");
    transport.close();
  });

  test("one whose time ends before it connected is told as unreachable where the transport reports that", async () => {
    const origin = httpOrigin("http", HOST, 1, failures.refusal);
    for (const [reportsUnreachable, message] of [
      [true, `unreachable ${HOST}:1`],
      [false, "The request did not finish within its time limit"],
    ] as const) {
      const asked = signal();
      const transport = createTextTransport(
        options(origin, { reportsUnreachable, lookup: () => (() => asked.give()) as unknown as LookupFunction }),
      );
      const late = new AbortController();
      const pending = rejection(transport.requestInParts(get(origin, "/", { signalUntilSent: late.signal })));
      // oxlint-disable-next-line no-await-in-loop -- one transport after the other.
      await asked.given;
      late.abort(new DOMException("The operation timed out.", "TimeoutError"));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await pending).message).toContain(message);
      transport.close();
    }
  });

  test("one that had aborted is refused before any socket, a deadline as one", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const kinds = [];
    for (const reason of [undefined, new DOMException("The operation timed out.", "TimeoutError")]) {
      const pending = transport.requestInParts(get(origin, "/", { signalUntilSent: AbortSignal.abort(reason) }));
      // oxlint-disable-next-line no-await-in-loop -- one request after the other.
      kinds.push((await rejection(pending)).kind);
    }
    expect(kinds).toEqual(["aborted", "timeout"]);
    expect(listener.accepted()).toBe(0);
    transport.close();
  });

  test("it keeps nothing of a request that was sent, stopped or closed, since it may outlive many", async () => {
    const { listener } = await heldListener();
    const origin = originOf(listener);
    const transport = createTextTransport(options(origin));
    const signalUntilSent = new AbortController().signal;
    const listening = () => getEventListeners(signalUntilSent, "abort").length;
    const holding = await transport.requestInParts(get(origin, "/held", { signalUntilSent }));
    const own = new AbortController();
    const stopped = rejection(transport.requestInParts(get(origin, "/own", { signal: own.signal, signalUntilSent })));
    const sent = transport.request({ ...get(origin, "/sent", { signalUntilSent }), maxResponseBytes: 100 });
    expect(listening()).toBe(2);

    own.abort();
    expect((await stopped).kind).toBe("aborted");
    expect(listening()).toBe(1);
    holding.close();
    await sent;
    expect(listening()).toBe(0);

    const { listener: other } = await heldListener();
    const closing = createTextTransport(options(originOf(other)));
    await closing.requestInParts(get(originOf(other), "/held"));
    const closed = rejection(closing.requestInParts(get(originOf(other), "/closed", { signalUntilSent })));
    closing.close();
    expect((await closed).kind).toBe("aborted");
    expect(listening()).toBe(0);
    transport.close();
  });
});
