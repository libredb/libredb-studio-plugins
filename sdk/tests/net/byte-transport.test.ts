/**
 * The byte request of `@libredb/provider-sdk/net`, `createByteTransport`, called as a provider package calls it: with a
 * lookup source standing for its call's socket egress service and a failure factory of its own, against listeners on
 * 127.0.0.1.
 *
 * Each measured rule holds under a test of its own name: GET and HEAD to an exact request target, PUT, POST and DELETE only on
 * a transport built to send them, a Range among the named request headers, the answer counted as it streams and its socket destroyed past the cap, a cut by `truncateAt`
 * reported and its socket never reused, no redirect followed and a refused one carrying its status and selected
 * headers, a 101 refused, every socket dialled through the caller's lookup, the signer called once per request at send
 * time with the Host sent, an https origin's verification and identity stated, and every refusal and failure the
 * caller's own error with no header value or query string in its sentence. A test waits on a signal a listener gives
 * (a request reaching it, a socket closing) or settles a promise with a plain await, never on a timer.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { ServerResponse } from "node:http";
import type { LookupFunction } from "node:net";
import {
  type ByteRequest,
  type ByteTransportOptions,
  createByteTransport,
  type HttpOrigin,
  httpOrigin,
  type LookupSource,
  neverSent,
  type SigningInput,
  type TlsMaterial,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import {
  closeAll,
  earlyListener,
  httpListener,
  httpsListener,
  jsonAnswer,
  type Listener,
  rawListener,
} from "../helpers/net-fixtures";
import { makeNetTlsMaterial, NAME_IDENTITY, type NetTlsMaterial } from "../helpers/tls-material";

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

/** The name every origin here dials; the stated lookup answers it with 127.0.0.1, so no resolver is asked. */
const HOST = "db.test";
const CLOSED = "The connection was closed, so the request did not complete";
const SWITCHED_PROTOCOLS =
  "The server switched the connection to another protocol, and this transport reads HTTP only, so the response was not read";

/** A lookup that answers every name with 127.0.0.1 and records each name it was asked. */
function loopbackLookup(asked: string[]): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    asked.push(hostname);
    if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  }) as unknown as LookupFunction;
}

/** A lookup source handing out `lookup`, recording each host it was asked for. */
function sourceOf(lookup: LookupFunction | null, hosts: string[] = []): LookupSource {
  return (host) => {
    hosts.push(host);
    return lookup;
  };
}

function originOf(listener: Listener, scheme: "http" | "https" = "http"): HttpOrigin {
  return httpOrigin(scheme, HOST, listener.port, failures.refusal);
}

function options(origin: HttpOrigin, overrides: Partial<ByteTransportOptions> = {}): ByteTransportOptions {
  return {
    origin,
    tls: null,
    maxSockets: 4,
    headers: {},
    lookup: sourceOf(loopbackLookup([])),
    failures,
    ...overrides,
  };
}

function get(path: string, overrides: Partial<ByteRequest> = {}): ByteRequest {
  return {
    method: "GET",
    target: { path, query: "" },
    signal: AbortSignal.timeout(5000),
    maxResponseBytes: 1024,
    ...overrides,
  };
}

function write(method: ByteRequest["method"], overrides: Partial<ByteRequest> = {}): ByteRequest {
  return { ...get("/b/k"), method, ...overrides };
}

/** A body the socket buffers take whole, so it counts as written though no server read it, and one larger than they are. */
const UNREAD_BODIES = [
  ["1 KiB", 1024],
  ["32 MiB", 32 * 1024 * 1024],
] as const;

/** What `run` threw, or a failure of this test when it threw nothing. */
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

/** What `pending` rejected with, awaited plainly. */
async function rejection(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw new Error("expected the request to fail");
}

/** A raw answer: the status line, the header lines and the body, written byte for byte. */
function raw(status: string, headers: readonly string[], body = ""): Buffer {
  return Buffer.from(`HTTP/1.1 ${status}\r\n${headers.map((line) => `${line}\r\n`).join("")}\r\n${body}`, "latin1");
}

let material: NetTlsMaterial;
beforeAll(() => {
  material = makeNetTlsMaterial();
}, 30_000);

afterEach(async () => {
  await closeAll();
});

describe("a byte request", () => {
  test("a ranged GET answers the server's bytes and stops at the cap", async () => {
    const ranged = await rawListener(() => ({
      bytes: raw("206 Partial Content", ["Content-Range: bytes 2-5/10", "Content-Length: 4"], "cdef"),
      end: true,
    }));
    const transport = createByteTransport(
      options(originOf(ranged), {
        requestHeaderNames: ["range"],
        responseHeaders: { names: ["content-range"] },
      }),
    );
    const answer = await transport.request(get("/b/k", { headers: { range: "bytes=2-5" } }));
    transport.close();
    expect({
      status: answer.status,
      bytes: answer.bytes.toString("latin1"),
      headers: answer.headers,
      truncated: answer.truncated,
    }).toEqual({ status: 206, bytes: "cdef", headers: [["content-range", "bytes 2-5/10"]], truncated: false });
    expect(ranged.requests[0]?.lines[0]).toBe("GET /b/k HTTP/1.1");
    expect(ranged.requests[0]?.lines.filter((line) => line.toLowerCase().startsWith("range:"))).toEqual([
      "range: bytes=2-5",
    ]);

    // One byte past the cap: refused as too large, and the socket the body was written on is destroyed.
    const over = await rawListener(() => ({ bytes: raw("200 OK", ["Content-Length: 5"], "abcde"), end: false }));
    const capped = createByteTransport(options(originOf(over)));
    const closed = over.nextClose();
    const failure = (await rejection(capped.request(get("/b/k", { maxResponseBytes: 4 })))) as CallerFailure;
    await closed;
    capped.close();
    expect({ caller: failure instanceof CallerFailure, kind: failure.kind, message: failure.message }).toEqual({
      caller: true,
      kind: "too-large",
      message: "The response exceeded the 4-byte limit for one response, so it was not read to the end",
    });
    expect(over.open()).toBe(0);
  });

  test("a HEAD answered with a content-length and no body resolves empty, and the next GET reuses its socket", async () => {
    const listener = await httpListener((request, response) => {
      response.writeHead(200, { "content-length": request.method === "HEAD" ? "1000" : "2" });
      response.end(request.method === "HEAD" ? undefined : "ok");
    });
    const transport = createByteTransport(options(originOf(listener), { maxSockets: 1 }));
    const head = await transport.request({ ...get("/b/k"), method: "HEAD" });
    const body = await transport.request(get("/b/k"));
    transport.close();
    expect({ status: head.status, length: head.bytes.length, truncated: head.truncated }).toEqual({
      status: 200,
      length: 0,
      truncated: false,
    });
    expect(body.bytes.toString("latin1")).toBe("ok");
    expect(listener.seen.map(({ method }) => method)).toEqual(["HEAD", "GET"]);
    expect(listener.accepted()).toBe(1);
  });

  test("a request header the transport was not built with, and a method other than GET and HEAD, are refused before any socket", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const transport = createByteTransport(options(originOf(listener), { requestHeaderNames: ["range"] }));
    const unnamed = await rejection(transport.request(get("/b/k", { headers: { "if-match": "x" } })));
    const put = await rejection(transport.request({ ...get("/b/k"), method: "PUT" } as unknown as ByteRequest));
    const post = await rejection(transport.request({ ...get("/b/k"), method: "POST" } as unknown as ByteRequest));
    transport.close();
    expect([unnamed, put, post].map((error) => error instanceof CallerRefusal)).toEqual([true, true, true]);
    expect((put as Error).message).toBe("Invalid method: this transport sends GET and HEAD only");
    expect(listener.accepted()).toBe(0);
  });
});

describe("a write, on a transport built to send it", () => {
  test("a request header of 8192 bytes is sent whole, since one may name an object by its percent-encoded key, and one byte more is refused", async () => {
    const listener = await rawListener(() => ({ bytes: raw("200 OK", ["Content-Length: 0"]), end: true }));
    const transport = createByteTransport(
      options(originOf(listener), { writeMethods: ["PUT"], requestHeaderNames: ["x-amz-copy-source"] }),
    );
    const source = "%C3%A9".repeat(8192 / 6 + 1).slice(0, 8192);
    await transport.request(write("PUT", { headers: { "x-amz-copy-source": source } }));
    const past = await rejection(transport.request(write("PUT", { headers: { "x-amz-copy-source": `${source}a` } })));
    transport.close();
    expect(listener.requests.map(({ lines }) => lines.filter((line) => /^x-amz-copy-source:/i.test(line)))).toEqual([
      [`x-amz-copy-source: ${source}`],
    ]);
    expect(past).toBeInstanceOf(CallerRefusal);
    expect((past as Error).message).toBe(
      "Invalid request headers: the value of x-amz-copy-source must be visible ASCII or space, at most 8192 bytes",
    );
  });

  test("a connection's own header keeps the 1024 bytes a request's may pass", () => {
    const origin = { scheme: "http", host: "127.0.0.1", port: 1 } as const;
    const built = (length: number) => () =>
      createByteTransport(options(origin, { headers: { "x-tenant": "a".repeat(length) } })).close();
    expect(built(1024)).not.toThrow();
    expect(built(1025)).toThrow(CallerRefusal);
  });

  test("PUT sends its body byte for byte with its type and length, and a signer is handed the bytes", async () => {
    const listener = await rawListener(() => ({ bytes: raw("200 OK", ["Content-Length: 0"]), end: true }));
    const inputs: SigningInput[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        writeMethods: ["PUT"],
        requestHeaderNames: ["x-amz-acl"],
        signer: {
          headerNames: ["authorization"],
          sign: (input) => {
            inputs.push(input);
            return { authorization: "signed" };
          },
        },
      }),
    );
    // Every byte value, so no text encoding stands between the caller and the wire.
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    const answer = await transport.request(
      write("PUT", { headers: { "x-amz-acl": "private" }, body: { bytes, contentType: "application/xml" } }),
    );
    transport.close();
    const sent = listener.requests[0];
    expect(answer.status).toBe(200);
    expect(sent?.lines[0]).toBe("PUT /b/k HTTP/1.1");
    expect(Buffer.from(bytes).equals(sent?.body ?? Buffer.alloc(0))).toBe(true);
    expect(sent?.lines.filter((line) => /^(content-|transfer-)/i.test(line)).sort()).toEqual([
      "content-length: 256",
      "content-type: application/xml",
    ]);
    expect(inputs.map(({ method, body, headers }) => ({ method, body, headers }))).toEqual([
      {
        method: "PUT",
        body: "",
        headers: {
          "x-amz-acl": "private",
          host: `${HOST}:${listener.port}`,
          "accept-encoding": "identity",
          "content-type": "application/xml",
          "content-length": "256",
        },
      },
    ]);
    expect(Buffer.from(inputs[0]?.bodyBytes ?? []).equals(Buffer.from(bytes))).toBe(true);
  });

  test("POST sends its body, its query and its type as PUT does, and hands the signer the bytes", async () => {
    const listener = await rawListener(() => ({ bytes: raw("200 OK", ["Content-Length: 2"], "ok"), end: true }));
    const inputs: SigningInput[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        writeMethods: ["POST"],
        signer: {
          headerNames: ["authorization"],
          sign: (input) => {
            inputs.push(input);
            return { authorization: "signed" };
          },
        },
      }),
    );
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    const answer = await transport.request(
      write("POST", { target: { path: "/b/k", query: "uploads=" }, body: { bytes, contentType: "application/xml" } }),
    );
    transport.close();
    const sent = listener.requests[0];
    expect([answer.status, answer.bytes.toString("latin1")]).toEqual([200, "ok"]);
    expect(sent?.lines[0]).toBe("POST /b/k?uploads= HTTP/1.1");
    expect(Buffer.from(bytes).equals(sent?.body ?? Buffer.alloc(0))).toBe(true);
    expect(sent?.lines.filter((line) => /^(content-|transfer-)/i.test(line)).sort()).toEqual([
      "content-length: 256",
      "content-type: application/xml",
    ]);
    expect(inputs.map(({ method, query, body }) => ({ method, query, body }))).toEqual([
      { method: "POST", query: "uploads=", body: "" },
    ]);
    expect(Buffer.from(inputs[0]?.bodyBytes ?? []).equals(Buffer.from(bytes))).toBe(true);
  });

  test("a body without a content type is written with its length alone, and the signer is shown no type", async () => {
    const listener = await rawListener(() => ({ bytes: raw("204 No Content", ["Connection: close"]), end: true }));
    const inputs: SigningInput[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        writeMethods: ["PUT", "POST"],
        signer: {
          headerNames: ["authorization"],
          sign: (input) => {
            inputs.push(input);
            return { authorization: "signed" };
          },
        },
      }),
    );
    for (const method of ["PUT", "POST"] as const) {
      for (const body of [{ bytes: Buffer.from([0, 255]) }, { bytes: Buffer.from([0, 255]), contentType: undefined }]) {
        await transport.request(write(method, { body } as Partial<ByteRequest>));
      }
    }
    transport.close();
    expect(listener.requests.map(({ body }) => [...body])).toEqual([1, 2, 3, 4].map(() => [0, 255]));
    for (const { lines } of listener.requests) {
      expect(lines.filter((line) => /^(content-|transfer-)/i.test(line))).toEqual(["content-length: 2"]);
    }
    expect(inputs.map(({ headers }) => [headers["content-length"], Object.hasOwn(headers, "content-type")])).toEqual(
      [1, 2, 3, 4].map(() => ["2", false]),
    );
  });

  test("a PUT or a POST without a body states a length of 0, and a DELETE states no length", async () => {
    const listener = await rawListener(() => ({ bytes: raw("204 No Content", ["Connection: close"]), end: true }));
    const inputs: SigningInput[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        writeMethods: ["PUT", "POST", "DELETE"],
        signer: {
          headerNames: ["authorization"],
          sign: (input) => {
            inputs.push(input);
            return { authorization: "signed" };
          },
        },
      }),
    );
    const put = await transport.request(write("PUT"));
    const posted = await transport.request(write("POST"));
    const removed = await transport.request(write("DELETE"));
    transport.close();
    expect([put.status, posted.status, removed.status]).toEqual([204, 204, 204]);
    expect(
      listener.requests.map(({ lines, body }) => [
        lines[0],
        lines.filter((line) => /^(content-|transfer-)/i.test(line)),
        body.length,
      ]),
    ).toEqual([
      ["PUT /b/k HTTP/1.1", ["content-length: 0"], 0],
      ["POST /b/k HTTP/1.1", ["content-length: 0"], 0],
      ["DELETE /b/k HTTP/1.1", [], 0],
    ]);
    // Absent, never empty bytes: a signer tells "no body" from a body of none by nothing else.
    expect(inputs.map((input) => [input.headers["content-length"] ?? "none", "bodyBytes" in input])).toEqual([
      ["0", false],
      ["0", false],
      ["none", false],
    ]);
  });

  test("the bytes sent are the bytes given at the call, whatever the caller writes into them later", async () => {
    let release: () => void = () => {};
    const listener = await httpListener((request, response) => {
      const answer = () => {
        response.writeHead(200, { "content-length": "0" });
        response.end();
      };
      if (request.url === "/held") release = answer;
      else answer();
      if (request.url === "/held") arrived();
    });
    let arrived: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const transport = createByteTransport(options(originOf(listener), { maxSockets: 1, writeMethods: ["PUT"] }));
    const ahead = transport.request(get("/held"));
    await held;
    const bytes = Buffer.from("given");
    const queued = transport.request(write("PUT", { body: { bytes, contentType: "text/plain" } }));
    // Let the call read its request before the caller reuses its buffer.
    await Promise.resolve();
    bytes.write("later");
    release();
    await ahead;
    await queued;
    transport.close();
    expect(listener.seen.map(({ method, body }) => [method, body])).toEqual([
      ["GET", ""],
      ["PUT", "given"],
    ]);
  });

  test("a method the transport was not built to send is refused before any socket, and the refusal names those it sends", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const reading = createByteTransport(options(originOf(listener)));
    const putting = createByteTransport(options(originOf(listener), { writeMethods: ["PUT"] }));
    const refusals = [
      await rejection(reading.request(write("PUT"))),
      await rejection(reading.request(write("DELETE"))),
      await rejection(putting.request(write("DELETE"))),
      await rejection(putting.request(write("POST"))),
      await rejection(putting.request({ ...write("PUT"), method: "put" } as unknown as ByteRequest)),
    ];
    reading.close();
    putting.close();
    expect(refusals.map((error) => [error instanceof CallerRefusal, (error as Error).message])).toEqual([
      [true, "Invalid method: this transport sends GET and HEAD only"],
      [true, "Invalid method: this transport sends GET and HEAD only"],
      [true, "Invalid method: this transport sends GET, HEAD and PUT only"],
      [true, "Invalid method: this transport sends GET, HEAD and PUT only"],
      [true, "Invalid method: this transport sends GET, HEAD and PUT only"],
    ]);
    expect(listener.accepted()).toBe(0);
  });

  test("a list of write methods that is not one is refused when the transport is built", async () => {
    const origin = httpOrigin("http", HOST, 9000, failures.refusal);
    const lists: unknown[] = ["PUT", ["PATCH"], ["post"], ["put"], ["GET"], [undefined], { 0: "PUT", length: 1 }, null];
    for (const writeMethods of lists) {
      const error = thrown(() =>
        createByteTransport(options(origin, { writeMethods } as unknown as Partial<ByteTransportOptions>)),
      );
      expect([error instanceof CallerRefusal, (error as Error).message]).toEqual([
        true,
        "Invalid writeMethods: expected an array of PUT, POST and DELETE",
      ]);
    }
    // The list is read once: a method added to it later is still not sent.
    const listed: ("PUT" | "DELETE")[] = ["PUT"];
    const transport = createByteTransport(options(origin, { writeMethods: listed }));
    listed.push("DELETE");
    const refused = await rejection(transport.request(write("DELETE")));
    transport.close();
    expect((refused as Error).message).toBe("Invalid method: this transport sends GET, HEAD and PUT only");
  });

  test("a body that is not one, or one on another method than PUT and POST, is refused before any socket", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const transport = createByteTransport(options(originOf(listener), { writeMethods: ["PUT", "POST", "DELETE"] }));
    const bytes = Buffer.from("x");
    const noBody = "Invalid body: only a PUT or a POST carries one";
    const invalid =
      "Invalid body: expected bytes and, where a content type is given, type/subtype of visible ASCII and space, at most 1024 bytes";
    const cases: ReadonlyArray<readonly [ByteRequest["method"], unknown, string]> = [
      ["DELETE", { bytes, contentType: "text/plain" }, noBody],
      ["GET", { bytes, contentType: "text/plain" }, noBody],
      ["HEAD", { bytes, contentType: "text/plain" }, noBody],
      ["PUT", null, invalid],
      ["POST", null, invalid],
      ["PUT", "text", invalid],
      ["PUT", bytes, invalid],
      ["PUT", { bytes: "text", contentType: "text/plain" }, invalid],
      ["PUT", { bytes: [1, 2], contentType: "text/plain" }, invalid],
      ["PUT", { contentType: "text/plain" }, invalid],
      ["PUT", {}, invalid],
      ["PUT", { bytes, contentType: null }, invalid],
      ["PUT", { bytes, contentType: "" }, invalid],
      ["PUT", { bytes, contentType: "text" }, invalid],
      ["PUT", { bytes, contentType: "text/plain\r\nx-injected: 1" }, invalid],
      ["PUT", { bytes, contentType: `text/${"x".repeat(1020)}` }, invalid],
    ];
    for (const [method, body, message] of cases) {
      const error = await rejection(transport.request(write(method, { body } as unknown as Partial<ByteRequest>)));
      expect([error instanceof CallerRefusal, (error as Error).message]).toEqual([true, message]);
    }
    transport.close();
    expect(listener.accepted()).toBe(0);
  });

  test("bytes whose buffer was transferred away are refused before any socket, never written as an empty body", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const transport = createByteTransport(options(originOf(listener), { writeMethods: ["PUT"] }));
    const bytes = new Uint8Array([1, 2, 3]);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    const error = await rejection(transport.request(write("PUT", { body: { bytes, contentType: "text/plain" } })));
    expect([error instanceof CallerRefusal, (error as Error).message]).toEqual([
      true,
      "Invalid body: the buffer of its bytes was transferred away, so they are no longer there to send",
    ]);
    // An empty body of its own is one a PUT may write.
    const empty = await transport.request(
      write("PUT", { body: { bytes: new Uint8Array(0), contentType: "text/plain" } }),
    );
    transport.close();
    expect(empty.status).toBe(200);
  });

  test.each(UNREAD_BODIES)(
    "an answer that comes before the whole body of %s was read ends the request, and the next one gets a socket",
    async (_size, length) => {
      // A server that refuses on the head alone reads no more of the body and leaves the connection open.
      let count = 0;
      const early = await earlyListener(() => {
        count += 1;
        return count === 1
          ? raw("403 Forbidden", ["Content-Length: 6"], "denied")
          : raw("200 OK", ["Content-Length: 2"], "ok");
      });
      const transport = createByteTransport(options(originOf(early), { maxSockets: 1, writeMethods: ["PUT"] }));
      const refused = await transport.request(
        write("PUT", { body: { bytes: Buffer.alloc(length), contentType: "application/octet-stream" } }),
      );
      const next = await transport.request(get("/b/k"));
      transport.close();
      expect([refused.status, refused.bytes.toString("latin1"), refused.truncated]).toEqual([403, "denied", false]);
      expect([next.status, next.bytes.toString("latin1")]).toEqual([200, "ok"]);
      expect(early.accepted()).toBe(2);
    },
  );

  test.each(UNREAD_BODIES)(
    "the slot of a request of %s answered early is free only once its socket has closed, so one cancelled before is never sent",
    async (_size, length) => {
      const early = await earlyListener(() => raw("403 Forbidden", ["Content-Length: 6"], "denied"));
      const signed: string[] = [];
      const transport = createByteTransport(
        options(originOf(early), {
          maxSockets: 1,
          writeMethods: ["PUT"],
          signer: {
            headerNames: ["authorization"],
            sign: ({ path }) => {
              signed.push(path);
              return { authorization: "x" };
            },
          },
        }),
      );
      await transport.request(
        write("PUT", { body: { bytes: Buffer.alloc(length), contentType: "application/octet-stream" } }),
      );
      const stop = new AbortController();
      const cancelled = rejection(transport.request(get("/b/k", { signal: stop.signal })));
      stop.abort();
      expect(await cancelled).toMatchObject({ kind: "aborted" });
      transport.close();
      expect(signed).toHaveLength(1);
      expect(early.accepted()).toBe(1);
    },
  );

  test("a refused write without a body and an accepted one with a body leave their connection to the next request", async () => {
    const listener = await httpListener((request, response) => {
      jsonAnswer(request.method === "DELETE" ? 403 : 200, "{}")(request, response, "");
    });
    const transport = createByteTransport(
      options(originOf(listener), { maxSockets: 1, writeMethods: ["PUT", "DELETE"] }),
    );
    const body = { bytes: Buffer.alloc(1024), contentType: "application/octet-stream" };
    const statuses: number[] = [];
    for (const request of [write("DELETE"), write("PUT", { body }), get("/b/k")]) {
      statuses.push((await transport.request(request)).status);
    }
    transport.close();
    expect(statuses).toEqual([403, 200, 200]);
    expect(listener.accepted()).toBe(1);
  });

  test.each([
    ["DELETE", undefined],
    ["POST", { bytes: Buffer.from("parts"), contentType: "application/xml" }],
  ] as const)(
    "a %s whose answer never came is a failure and is sent once, on a socket kept open from the request before",
    async (method, body) => {
      // The server drops the connection after it read the write: whether it carried it out, no client can tell.
      const listener = await httpListener((request, response) => {
        if (request.method === "GET") jsonAnswer(200, "{}")(request, response, "");
        else response.destroy();
      });
      const transport = createByteTransport(options(originOf(listener), { maxSockets: 1, writeMethods: [method] }));
      await transport.request(get("/b/k"));
      const failure = (await rejection(transport.request(write(method, { body })))) as CallerFailure;
      transport.close();
      expect([failure instanceof CallerFailure, failure.kind]).toEqual([true, "network"]);
      expect(listener.seen.map((seen) => [seen.method, seen.body])).toEqual([
        ["GET", ""],
        [method, body === undefined ? "" : "parts"],
      ]);
      expect(listener.accepted()).toBe(1);
    },
  );
});

describe("the cap and the cut", () => {
  test("a body one byte past the cap fails as too large and its socket is destroyed", async () => {
    const listener = await rawListener(() => ({
      bytes: raw("200 OK", ["Content-Length: 9"], "123456789"),
      end: false,
    }));
    const transport = createByteTransport(options(originOf(listener)));
    const closed = listener.nextClose();
    const failure = (await rejection(transport.request(get("/b/k", { maxResponseBytes: 8 })))) as CallerFailure;
    await closed;
    const exact = await rawListener(() => ({ bytes: raw("200 OK", ["Content-Length: 8"], "12345678"), end: true }));
    const whole = createByteTransport(options(originOf(exact)));
    const answer = await whole.request(get("/b/k", { maxResponseBytes: 8 }));
    transport.close();
    whole.close();
    expect({ kind: failure.kind, open: listener.open() }).toEqual({ kind: "too-large", open: 0 });
    expect({ bytes: answer.bytes.toString("latin1"), truncated: answer.truncated }).toEqual({
      bytes: "12345678",
      truncated: false,
    });
  });

  test("a body in parts is read whole at exactly the cap, refused a byte past it, and cut where truncateAt says", async () => {
    const listener = await httpListener((_request, response) => {
      for (const byte of Buffer.from("0123456789")) response.write(Buffer.of(byte));
      response.end();
    });
    const transport = createByteTransport(options(originOf(listener)));
    const exact = await transport.request(get("/b/k", { maxResponseBytes: 10 }));
    const past = await rejection(transport.request(get("/b/k", { maxResponseBytes: 9 })));
    const cut = await transport.request(get("/b/k", { maxResponseBytes: 10, truncateAt: 7 }));
    transport.close();
    expect({ bytes: exact.bytes.toString("latin1"), truncated: exact.truncated }).toEqual({
      bytes: "0123456789",
      truncated: false,
    });
    expect((past as CallerFailure).kind).toBe("too-large");
    expect({ bytes: cut.bytes.toString("latin1"), truncated: cut.truncated }).toEqual({
      bytes: "0123456",
      truncated: true,
    });
  });

  test("truncateAt keeps the first bytes, reports the cut and never reuses the socket", async () => {
    const listener = await httpListener((_request, response) => {
      response.writeHead(200, { "content-length": "10" });
      response.end("0123456789");
    });
    const transport = createByteTransport(options(originOf(listener), { maxSockets: 1 }));
    const cut = await transport.request(get("/b/k", { truncateAt: 4 }));
    const next = await transport.request(get("/b/k"));
    transport.close();
    expect({ bytes: cut.bytes.toString("latin1"), truncated: cut.truncated }).toEqual({
      bytes: "0123",
      truncated: true,
    });
    expect({ bytes: next.bytes.toString("latin1"), truncated: next.truncated }).toEqual({
      bytes: "0123456789",
      truncated: false,
    });
    expect(listener.accepted()).toBe(2);
  });
});

describe("a request that closes its connection", () => {
  test("it is answered whole and the next request opens a new connection, which a request without it leaves in use", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const transport = createByteTransport(options(originOf(listener), { maxSockets: 1 }));
    const accepted: number[] = [];
    for (const closesConnection of [undefined, false, true, undefined]) {
      const answer = await transport.request(get("/b/k", { closesConnection }));
      expect({ bytes: answer.bytes.toString("latin1"), truncated: answer.truncated }).toEqual({
        bytes: "{}",
        truncated: false,
      });
      accepted.push(listener.accepted());
    }
    transport.close();
    expect(accepted).toEqual([1, 1, 1, 2]);
  });

  test("its slot is free only once its socket has closed, so a request cancelled before is never signed or dialled", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const signed: string[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        maxSockets: 1,
        signer: {
          headerNames: ["authorization"],
          sign: ({ path }) => {
            signed.push(path);
            return { authorization: "x" };
          },
        },
      }),
    );
    await transport.request(get("/closing", { closesConnection: true }));
    const stop = new AbortController();
    const cancelled = rejection(transport.request(get("/cancelled", { signal: stop.signal })));
    stop.abort();
    expect(await cancelled).toMatchObject({ kind: "aborted" });
    await transport.request(get("/next"));
    transport.close();
    expect(signed).toEqual(["/closing", "/next"]);
    expect(listener.accepted()).toBe(2);
  });

  test("a cut, short, refused, too large, late or cancelled answer ends as it does without it, and the next request is answered", async () => {
    const listener = await rawListener(({ lines }) => {
      const path = lines[0].split(" ")[1];
      if (path === "/silent") return { bytes: Buffer.alloc(0), end: false };
      if (path === "/short") return { bytes: raw("200 OK", ["Content-Length: 9"], "012"), end: true };
      if (path === "/moved") return { bytes: raw("302 Found", ["Content-Length: 0"], ""), end: false };
      return { bytes: raw("200 OK", ["Content-Length: 10"], "0123456789"), end: false };
    });
    const ended = async (path: string, overrides: () => Partial<ByteRequest>): Promise<unknown> => {
      const transport = createByteTransport(options(originOf(listener), { maxSockets: 1 }));
      const outcome = await transport.request(get(path, overrides())).then(
        ({ bytes, truncated }) => ({ bytes: bytes.toString("latin1"), truncated }),
        ({ kind, message }: CallerFailure) => ({ kind, message }),
      );
      const next = await transport.request(get("/whole"));
      transport.close();
      return { outcome, next: next.bytes.toString("latin1") };
    };
    const cases = [
      ["/whole", () => ({ truncateAt: 4 }), { bytes: "0123", truncated: true }],
      ["/short", () => ({}), { kind: "network" }],
      ["/moved", () => ({}), { kind: "redirect" }],
      ["/whole", () => ({ maxResponseBytes: 4 }), { kind: "too-large" }],
      ["/silent", () => ({ signal: AbortSignal.timeout(50) }), { kind: "timeout" }],
      [
        "/silent",
        () => {
          const stop = new AbortController();
          setTimeout(() => stop.abort(), 50);
          return { signal: stop.signal };
        },
        { kind: "aborted" },
      ],
    ] as const;
    for (const [path, overrides, expected] of cases) {
      const without = await ended(path, overrides);
      expect(without).toMatchObject({ outcome: expected, next: "0123456789" });
      expect(await ended(path, () => ({ ...overrides(), closesConnection: true }))).toEqual(without);
    }
  });

  test("anything but true or false is refused before any socket", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const transport = createByteTransport(options(originOf(listener)));
    const refused = await rejection(transport.request(get("/b/k", { closesConnection: "yes" as unknown as boolean })));
    transport.close();
    expect(refused).toBeInstanceOf(CallerRefusal);
    expect((refused as Error).message).toBe("Invalid closesConnection: expected true or false");
    expect(listener.accepted()).toBe(0);
  });
});

describe("a signal that holds until a request is sent", () => {
  /** Answers any path with 200 but `/held`, whose response the test is given. */
  const heldListener = async () => {
    const { promise: held, resolve } = Promise.withResolvers<ServerResponse>();
    const listener = await httpListener((request, response, body) => {
      if (request.url === "/held") resolve(response);
      else jsonAnswer(200, "{}")(request, response, body);
    });
    const transport = createByteTransport(options(originOf(listener), { maxSockets: 1, writeMethods: ["PUT"] }));
    return { listener, held, transport };
  };
  const put = (path: string, overrides: Partial<ByteRequest>): ByteRequest => ({
    ...get(path, overrides),
    method: "PUT",
  });
  const never = new AbortController().signal;

  test("one that waits for a socket is never sent, and the next in line is", async () => {
    const { listener, held, transport } = await heldListener();
    const [stop, deadline] = [new AbortController(), new AbortController()];
    const holding = transport.request(get("/held"));
    const waiting = [stop, deadline].map(({ signal }) =>
      rejection(transport.request(put("/write", { signal: never, signalUntilSent: signal }))),
    );
    const next = transport.request(get("/next"));

    stop.abort();
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));

    const failed = await Promise.all(waiting);
    expect(failed).toMatchObject([{ kind: "aborted" }, { kind: "timeout" }]);
    expect(failed.map(neverSent)).toEqual([true, true]);
    (await held).end();
    await Promise.all([holding, next]);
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
  test.each(orders)(
    "one is not sent on the socket of a request that the same stop ended, and the next in line is: %s",
    async (_order, signalsOf) => {
      const { listener, held, transport } = await heldListener();
      const stop = new AbortController();
      const [ahead, inLine] = signalsOf(stop.signal);
      const stopped = [get("/held", { signal: ahead }), put("/write", { signal: never, signalUntilSent: inLine })].map(
        (request) => rejection(transport.request(request)),
      );
      const next = transport.request(get("/next"));
      await held;

      stop.abort();

      expect(await Promise.all(stopped)).toMatchObject([{ kind: "aborted" }, { kind: "aborted" }]);
      await next;
      expect(listener.seen.map(({ url }) => url)).toEqual(["/held", "/next"]);
      transport.close();
    },
  );

  test("one that was sent goes on to its answer", async () => {
    const { held, transport } = await heldListener();
    const stop = new AbortController();
    const sent = transport.request(put("/held", { signal: never, signalUntilSent: stop.signal }));
    const response = await held;

    stop.abort();
    response.end("stored");

    expect((await sent).bytes.toString("latin1")).toBe("stored");
    transport.close();
  });

  test("one that had aborted, or that a later field of the request aborts, is refused at once and first, also where the socket is taken", async () => {
    const { listener, held, transport } = await heldListener();
    const holding = transport.request(get("/held"));
    const response = await held;
    const stop = new AbortController();
    const aborting: ByteRequest = {
      ...put("/write", { signal: never, signalUntilSent: stop.signal }),
      get target() {
        stop.abort();
        return { path: "/write", query: "" };
      },
    };
    // DELETE is no method of this transport, which is not what the request is told.
    const before = await rejection(
      transport.request({ ...put("/write", { signalUntilSent: AbortSignal.abort() }), method: "DELETE" }),
    );
    const during = await rejection(transport.request(aborting));
    expect([before, during]).toMatchObject([{ kind: "aborted" }, { kind: "aborted" }]);
    expect([before, during].map(neverSent)).toEqual([true, true]);
    response.end();
    await holding;
    expect(listener.seen.map(({ url }) => url)).toEqual(["/held"]);
    transport.close();
  });

  test("it is read once, so another that a later read answers stops nothing", async () => {
    const { transport } = await heldListener();
    const answers = [never, AbortSignal.abort()];
    let reads = 0;
    const request: ByteRequest = {
      ...put("/write", { signal: never }),
      get signalUntilSent() {
        return answers[reads++];
      },
    };
    expect((await transport.request(request)).status).toBe(200);
    expect(reads).toBe(1);
    transport.close();
  });

  test("one that its signer stops is not sent", async () => {
    const { listener } = await heldListener();
    const stop = new AbortController();
    const signed = createByteTransport(
      options(originOf(listener), {
        signer: {
          headerNames: ["authorization"],
          sign: () => {
            stop.abort();
            return { authorization: "signed" };
          },
        },
      }),
    );
    const failed = await rejection(signed.request(get("/write", { signal: never, signalUntilSent: stop.signal })));
    expect(failed).toMatchObject({ kind: "aborted" });
    expect(neverSent(failed)).toBe(true);
    expect(listener.accepted()).toBe(0);
    signed.close();
  });

  test("it keeps nothing of a request that was sent, stopped or closed, since it may outlive many", async () => {
    const { held, transport } = await heldListener();
    const signalUntilSent = new AbortController().signal;
    const listening = () => getEventListeners(signalUntilSent, "abort").length;
    const own = new AbortController();
    const holding = transport.request(get("/held", { signalUntilSent }));
    const stopped = rejection(transport.request(get("/own", { signal: own.signal, signalUntilSent })));
    expect(listening()).toBe(2);

    own.abort();
    await stopped;
    expect(listening()).toBe(1);
    (await held).end();
    await holding;
    expect(listening()).toBe(0);

    const { transport: closing } = await heldListener();
    const closed = ["/held", "/closed"].map((path) => rejection(closing.request(get(path, { signalUntilSent }))));
    closing.close();
    expect(await Promise.all(closed)).toMatchObject([{ kind: "aborted" }, { kind: "aborted" }]);
    expect(listening()).toBe(0);
    transport.close();
  });
});

describe("redirects and protocol switches", () => {
  test("a redirect is refused unread, never followed, and carries its status and selected headers", async () => {
    const elsewhere = await httpListener(jsonAnswer(200, "{}"));
    const token = crypto.randomUUID();
    const listener = await httpListener((_request, response: ServerResponse) => {
      response.writeHead(302, [
        ["location", `http://127.0.0.1:${elsewhere.port}/next?token=${token}`],
        ["set-cookie", `session=${token}`],
        ["x-amz-bucket-region", "eu-west-1"],
        ["x-amz-meta-a", "1"],
      ]);
      response.end("moved");
    });
    const transport = createByteTransport(
      options(originOf(listener), {
        responseHeaders: { names: ["x-amz-bucket-region"], prefixes: ["x-amz-meta-"] },
      }),
    );
    const failure = (await rejection(transport.request(get("/b/k")))) as CallerFailure;
    transport.close();
    expect({ caller: failure instanceof CallerFailure, kind: failure.kind, message: failure.message }).toEqual({
      caller: true,
      kind: "redirect",
      message: `The server answered HTTP 302, a redirect to http://127.0.0.1:${elsewhere.port}, and redirects are not followed`,
    });
    expect(failure.detail?.redirect).toEqual({
      status: 302,
      headers: [
        ["x-amz-bucket-region", "eu-west-1"],
        ["x-amz-meta-a", "1"],
      ],
      headersTruncated: false,
    });
    expect(JSON.stringify(failure.detail)).not.toContain(token);
    expect(elsewhere.accepted()).toBe(0);
  });

  test("a 101 is refused as a network failure with or without the upgrade headers", async () => {
    const outcomes: unknown[] = [];
    for (const lines of [[], ["Connection: Upgrade", "Upgrade: h2c"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one listener at a time, so each close is its own.
      const listener = await rawListener(() => ({ bytes: raw("101 Switching Protocols", lines), end: false }));
      const transport = createByteTransport(options(originOf(listener)));
      const closed = listener.nextClose();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const failure = (await rejection(transport.request(get("/b/k")))) as CallerFailure;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await closed;
      transport.close();
      outcomes.push({ kind: failure.kind, message: failure.message, open: listener.open() });
    }
    expect(outcomes).toEqual([
      { kind: "network", message: SWITCHED_PROTOCOLS, open: 0 },
      { kind: "network", message: SWITCHED_PROTOCOLS, open: 0 },
    ]);
  });
});

describe("the lookup", () => {
  test("a lookup source that refuses the host builds nothing", () => {
    const refused = new Error("the egress service refused this destination");
    const error = thrown(() =>
      createByteTransport(
        options(httpOrigin("http", HOST, 9000, failures.refusal), {
          lookup: () => {
            throw refused;
          },
        }),
      ),
    );
    expect(error).toBe(refused);
  });

  test("a lookup that refuses the address it resolved rejects with that refusal and dials nothing", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const refused = new Error("the egress service refused a link-local answer");
    const transport = createByteTransport(
      options(originOf(listener), {
        lookup: () =>
          ((_hostname: string, _options: unknown, callback: (error: Error) => void) =>
            callback(refused)) as unknown as LookupFunction,
      }),
    );
    const error = await rejection(transport.request(get("/b/k")));
    transport.close();
    expect(error).toBe(refused);
    expect(listener.accepted()).toBe(0);

    // A source asked once with the origin's host, and a lookup asked once per socket, not once per request.
    const hosts: string[] = [];
    const asked: string[] = [];
    const pooled = createByteTransport(
      options(originOf(listener), { maxSockets: 1, lookup: sourceOf(loopbackLookup(asked), hosts) }),
    );
    await pooled.request(get("/one"));
    await pooled.request(get("/two"));
    pooled.close();
    expect({ hosts, asked, accepted: listener.accepted() }).toEqual({ hosts: [HOST], asked: [HOST], accepted: 1 });
  });

  test("a missing lookup source is refused by name", () => {
    const origin = httpOrigin("http", HOST, 9000, failures.refusal);
    const missing = thrown(() =>
      createByteTransport({ ...options(origin), lookup: undefined } as unknown as ByteTransportOptions),
    );
    const unanswered = thrown(() =>
      createByteTransport(options(origin, { lookup: (() => 42) as unknown as LookupSource })),
    );
    expect([missing, unanswered].map((error) => [error instanceof CallerRefusal, (error as Error).message])).toEqual([
      [true, "Invalid lookup: expected the source of the lookup this connection's sockets dial through"],
      [true, "Invalid lookup: the source answered neither a lookup nor null"],
    ]);
  });
});

describe("the signer", () => {
  test("the signer is called once per request with the Host the request is sent with", async () => {
    const credential = crypto.randomUUID();
    const listener = await rawListener(() => ({ bytes: raw("200 OK", ["Content-Length: 2"], "ok"), end: true }));
    const inputs: SigningInput[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        headers: { "x-connection": "c" },
        requestHeaderNames: ["range"],
        signer: {
          headerNames: ["authorization"],
          sign: (input) => {
            inputs.push(input);
            return { authorization: credential };
          },
        },
      }),
    );
    await transport.request(
      get("/b/k", { target: { path: "/b/k", query: "x-id=GetObject" }, headers: { range: "bytes=0-1" } }),
    );
    transport.close();
    const lines = listener.requests[0]?.lines ?? [];
    const hostLines = lines.filter((line) => line.toLowerCase().startsWith("host:"));
    expect(hostLines.length).toBe(1);
    expect(inputs.length).toBe(1);
    const input = inputs[0];
    expect({
      method: input.method,
      host: input.host,
      path: input.path,
      query: input.query,
      body: input.body,
      frozen: Object.isFrozen(input.headers),
      headers: input.headers,
    }).toEqual({
      method: "GET",
      host: hostLines[0].slice("host:".length).trim(),
      path: "/b/k",
      query: "x-id=GetObject",
      body: "",
      frozen: true,
      headers: {
        "x-connection": "c",
        range: "bytes=0-1",
        host: `${HOST}:${listener.port}`,
        "accept-encoding": "identity",
      },
    });
    expect(lines[0]).toBe("GET /b/k?x-id=GetObject HTTP/1.1");
    const authorization = lines.findIndex((line) => line.toLowerCase().startsWith("authorization:"));
    const encoding = lines.findIndex((line) => line.toLowerCase().startsWith("accept-encoding:"));
    expect(lines[authorization]).toBe(`authorization: ${credential}`);
    expect(authorization).toBeGreaterThan(encoding);
  });

  test("a queued request is signed only at send time, and a cancelled one never", async () => {
    // One promise per request reaching the listener, resolved with its response, which the test answers.
    const reach: Array<(response: ServerResponse) => void> = [];
    const reached = [0, 1].map(() => new Promise<ServerResponse>((resolve) => reach.push(resolve)));
    let count = 0;
    const listener = await httpListener((_request, response) => {
      reach[count]?.(response);
      count += 1;
    });
    const signed: string[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        maxSockets: 1,
        signer: {
          headerNames: ["authorization"],
          sign: (input) => {
            signed.push(input.path);
            return { authorization: "signed" };
          },
        },
      }),
    );
    const one = transport.request(get("/one"));
    const cancel = new AbortController();
    const cancelled = transport.request(get("/cancelled", { signal: cancel.signal }));
    const two = transport.request(get("/two"));
    const first = await reached[0];
    expect(signed).toEqual(["/one"]);
    cancel.abort();
    const stopped = (await rejection(cancelled)) as CallerFailure;
    first.writeHead(200, { "content-length": "0" });
    first.end();
    await one;
    // The second request reaches the listener only once it is signed and sent.
    const second = await reached[1];
    second.writeHead(200, { "content-length": "0" });
    second.end();
    await two;
    transport.close();
    expect({ kind: stopped.kind, signed, seen: listener.seen.map(({ url }) => url) }).toEqual({
      kind: "aborted",
      signed: ["/one", "/two"],
      seen: ["/one", "/two"],
    });
  });

  test("a request that the stop of the one ahead of it stops too is never signed or dialled for", async () => {
    const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
    const listener = await httpListener((request, response, body) => {
      if (request.url === "/ahead") arrive();
      else jsonAnswer(200, "{}")(request, response, body);
    });
    const signed: string[] = [];
    const dialled: string[] = [];
    const transport = createByteTransport(
      options(originOf(listener), {
        maxSockets: 1,
        lookup: sourceOf(loopbackLookup(dialled)),
        signer: {
          headerNames: ["authorization"],
          sign: ({ path }) => {
            signed.push(path);
            return { authorization: "signed" };
          },
        },
      }),
    );
    const stop = new AbortController();
    const stopped = ["/ahead", "/stopped"].map((path) =>
      rejection(transport.request(get(path, { signal: stop.signal }))),
    );
    const next = transport.request(get("/next"));
    await arrived;
    stop.abort();
    expect(await Promise.all(stopped)).toMatchObject([{ kind: "aborted" }, { kind: "aborted" }]);
    await next;
    transport.close();
    expect({ signed, dialled }).toEqual({ signed: ["/ahead", "/next"], dialled: [HOST, HOST] });
  });

  test("a signer that throws rejects with its error and frees its slot", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const thrownBySigner = new Error("the signer could not sign");
    let calls = 0;
    const transport = createByteTransport(
      options(originOf(listener), {
        maxSockets: 1,
        signer: {
          headerNames: ["authorization"],
          sign: () => {
            calls += 1;
            if (calls === 1) throw thrownBySigner;
            return { authorization: "signed" };
          },
        },
      }),
    );
    const error = await rejection(transport.request(get("/first")));
    expect({ same: error === thrownBySigner, accepted: listener.accepted() }).toEqual({ same: true, accepted: 0 });
    const next = await transport.request(get("/second"));
    transport.close();
    expect({ status: next.status, seen: listener.seen.map(({ url }) => url) }).toEqual({
      status: 200,
      seen: ["/second"],
    });

    // Connection headers never carry Authorization, and a signer returning a name it did not list is refused.
    const origin = originOf(listener);
    const credentialHeader = thrown(() =>
      createByteTransport(options(origin, { headers: { authorization: crypto.randomUUID() } })),
    );
    const unlisted = createByteTransport(
      options(origin, { signer: { headerNames: ["authorization"], sign: () => ({ "x-other": "v" }) } }),
    );
    const refused = await rejection(unlisted.request(get("/unlisted")));
    unlisted.close();
    expect([credentialHeader instanceof CallerRefusal, refused instanceof CallerRefusal]).toEqual([true, true]);
    expect(listener.seen.map(({ url }) => url)).toEqual(["/second"]);
  });
});

describe("TLS", () => {
  test("an https origin states its verification and identity, and the certificate is checked against the stated identity", async () => {
    const secure = await httpsListener(material.byName, (_request, response) => {
      response.writeHead(200, { "content-length": "2" });
      response.end("ok");
    });
    const origin = originOf(secure, "https");
    const unstated: unknown[] = [null, { identity: NAME_IDENTITY }, { rejectUnauthorized: true, identity: "" }];
    for (const tls of unstated) {
      const error = thrown(() => createByteTransport(options(origin, { tls: tls as TlsMaterial | null })));
      expect(error).toBeInstanceOf(CallerRefusal);
    }
    // The dialled host is db.test, which the certificate does not name: the stated identity is the tunnel's far end.
    const trusted = createByteTransport(
      options(origin, { tls: { rejectUnauthorized: true, ca: Buffer.from(material.ca), identity: NAME_IDENTITY } }),
    );
    const answer = await trusted.request(get("/b/k"));
    trusted.close();
    const other = createByteTransport(
      options(origin, { tls: { rejectUnauthorized: true, ca: Buffer.from(material.ca), identity: "other.test" } }),
    );
    const failure = (await rejection(other.request(get("/b/k")))) as CallerFailure;
    other.close();
    expect(answer.bytes.toString("latin1")).toBe("ok");
    expect({ caller: failure instanceof CallerFailure, kind: failure.kind }).toEqual({ caller: true, kind: "tls" });
    expect(secure.seen.map(({ servername }) => servername)).toEqual([NAME_IDENTITY]);
  });
});

describe("the caller's errors", () => {
  test("every refusal and failure is the caller's own error", async () => {
    const origin = httpOrigin("http", HOST, 9000, failures.refusal);
    const refusals = [
      thrown(() => createByteTransport(options(origin, { maxSockets: 0 }))),
      thrown(() => createByteTransport(options(origin, { responseHeaders: { names: ["set-cookie"] } }))),
      thrown(() => createByteTransport(options(origin, { requestHeaderNames: ["host"] }))),
    ];
    expect(refusals.map((error) => error instanceof CallerRefusal)).toEqual([true, true, true]);
    for (const member of ["refusal", "failure", "unreachable"] as const) {
      const partial = { ...failures, [member]: undefined };
      const error = thrown(() =>
        createByteTransport({ ...options(origin), failures: partial } as unknown as ByteTransportOptions),
      );
      expect({ type: error instanceof TypeError, message: (error as Error).message }).toEqual({
        type: true,
        message: `Invalid failures: expected a function under ${member}`,
      });
    }
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const transport = createByteTransport(options(originOf(listener)));
    const badTarget = await rejection(transport.request(get("/b/../k?")));
    const badTruncate = await rejection(transport.request(get("/b/k", { maxResponseBytes: 4, truncateAt: 5 })));
    transport.close();
    const closed = (await rejection(transport.request(get("/b/k")))) as CallerFailure;
    expect([badTarget instanceof CallerRefusal, badTruncate instanceof CallerRefusal]).toEqual([true, true]);
    expect({ caller: closed instanceof CallerFailure, kind: closed.kind, message: closed.message }).toEqual({
      caller: true,
      kind: "aborted",
      message: CLOSED,
    });
  });

  test("no failure sentence carries a header value or a query string", async () => {
    const query = crypto.randomUUID();
    const signature = crypto.randomUUID();
    const connection = crypto.randomUUID();
    const listener = await httpListener((request, response) => {
      if (request.url?.startsWith("/moved")) {
        response.writeHead(301, { location: `http://elsewhere.test/${query}?q=${query}` });
        response.end();
      } else if (request.url?.startsWith("/cut")) {
        response.writeHead(200, { "content-length": "100" });
        response.write("partial");
        request.socket.destroy();
      } else {
        response.writeHead(200, { "content-length": "100" });
        response.end("x".repeat(100));
      }
    });
    const transport = createByteTransport(
      options(originOf(listener), {
        headers: { "x-connection": connection },
        signer: { headerNames: ["authorization"], sign: () => ({ authorization: signature }) },
      }),
    );
    const target = (path: string) => ({ path, query: `q=${query}` });
    const errors = [
      await rejection(transport.request(get("/moved", { target: target("/moved") }))),
      await rejection(transport.request(get("/big", { target: target("/big"), maxResponseBytes: 8 }))),
      await rejection(transport.request(get("/cut", { target: target("/cut") }))),
    ];
    transport.close();
    expect(errors.map((error) => (error as CallerFailure).kind)).toEqual(["redirect", "too-large", "network"]);
    for (const error of errors) {
      const text = `${(error as Error).message} ${JSON.stringify((error as CallerFailure).detail ?? null)}`;
      for (const marker of [query, signature, connection]) expect(text).not.toContain(marker);
    }
  });
});
