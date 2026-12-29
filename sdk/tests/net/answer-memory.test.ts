/**
 * An answer that comes in many small parts takes memory for its bytes alone, on both transports and in the rest of an
 * answer that is read in parts.
 *
 * Each case runs in a Node child whose old space is too small for one object a part, so a transport that kept the parts
 * ends that child at its heap limit within seconds and never grows the test process. The child is its own server. For
 * the two transports it writes the answer in chunks of one byte, and node:http hands on each chunk as a part of its own
 * however many of them one read of the socket brought. A stream that is read in parts joins those, so for the rest it
 * writes one byte in each turn of the event loop, and each is read before the next is written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as net from "node:net";
import path from "node:path";
import type { createByteTransport, createTextTransport, httpOrigin } from "@libredb/provider-sdk/net";
import { boundedChild } from "../helpers/node-child";

/** The old space of a child: many times the answer's bytes, and less than an object for each part of any case needs. */
const HEAP_LIMIT_MIB = 32;
/**
 * How long a child may run. It bounds a child that hangs, and no case is near it: each takes a second or two, and several
 * times that on a busy machine.
 */
const CHILD_TIMEOUT_MS = 60_000;

interface ChildDeps {
  readonly createByteTransport: typeof createByteTransport;
  readonly createTextTransport: typeof createTextTransport;
  readonly httpOrigin: typeof httpOrigin;
  readonly net: typeof net;
}

interface ChildReport {
  readonly length: number;
  readonly asSent: boolean;
}

/** Runs in the child, from its text, so it names nothing outside itself: one answer read whole by the transport `name`. */
async function runCase(deps: ChildDeps, name: string): Promise<ChildReport> {
  // Fewer for the rest, since each of its parts takes a turn of the event loop.
  const parts = name === "rest" ? 300_000 : 1_000_000;
  const piece = Buffer.from("1\r\na\r\n".repeat(10_000));
  const server = deps.net.createServer((socket) => {
    socket.once("data", () => {
      if (name === "rest") {
        let unsent = parts;
        const writeOne = (): void => {
          socket.write("a");
          unsent -= 1;
          if (unsent > 0) setImmediate(writeOne);
          else socket.end();
        };
        socket.setNoDelay(true);
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${parts}\r\nConnection: close\r\n\r\n`);
        setImmediate(writeOne);
        return;
      }
      let left = parts / 10_000;
      const write = (): void => {
        while (left > 0) {
          left -= 1;
          if (!socket.write(piece)) {
            socket.once("drain", write);
            return;
          }
        }
        socket.end("0\r\n\r\n");
      };
      socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
      write();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const refusal = (message: string) => new Error(message);
  const origin = deps.httpOrigin("http", "127.0.0.1", (server.address() as net.AddressInfo).port, refusal);
  const options = {
    origin,
    tls: null,
    maxSockets: 1,
    headers: {},
    lookup: () => null,
    failures: { refusal, failure: (_kind: string, message: string) => new Error(message), unreachable: refusal },
  };
  const signal = AbortSignal.timeout(50_000);
  const read = async (): Promise<string> => {
    if (name !== "bytes") {
      const transport = deps.createTextTransport(options);
      const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
      if (name === "rest") return (await transport.requestInParts({ method: "GET", url, signal })).rest(parts);
      return (await transport.request({ method: "GET", url, signal, maxResponseBytes: parts })).text;
    }
    const transport = deps.createByteTransport(options);
    const target = { path: "/", query: "" };
    const answer = await transport.request({ method: "GET", target, signal, maxResponseBytes: parts });
    return answer.bytes.toString("latin1");
  };
  const text = await read();
  server.close();
  return { length: text.length, asSent: text === "a".repeat(parts) };
}

const child = boundedChild({
  label: "answer-memory",
  imports: [
    {
      from: path.join(import.meta.dir, "..", "..", "src", "net", "index.ts"),
      names: ["createByteTransport", "createTextTransport", "httpOrigin"],
    },
    { from: "node:net", defaultAs: "net" },
  ],
  runCase,
  heapLimitMiB: HEAP_LIMIT_MIB,
  timeoutMs: CHILD_TIMEOUT_MS,
});

beforeAll(() => child.build(), 60_000);
afterAll(() => child.remove());

describe(`an answer in parts of one byte, in a Node child under --max-old-space-size=${HEAP_LIMIT_MIB}`, () => {
  test.each([
    ["text", 1_000_000, "by the text transport"],
    ["bytes", 1_000_000, "by the byte transport"],
    ["rest", 300_000, "as the rest of an answer read in parts"],
  ])(
    "%s: %d parts are read whole %s",
    async (name, parts) => {
      expect(await child.run<ChildReport>(name)).toEqual({ length: parts, asSent: true });
    },
    70_000,
  );
});
