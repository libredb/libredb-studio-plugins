/**
 * The socket of a request that failed, in this Bun process and in a Node child: the next request in line gets its slot,
 * however the request failed, and a transport that is closed right behind a cancel or a failure dials for none that
 * waited.
 *
 * `runCase` runs from its text in the child, so it names nothing outside itself but `deps`. Every listener binds
 * 127.0.0.1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import tcp from "node:net";
import { join } from "node:path";
import { createTextTransport, httpOrigin, type LookupSource } from "@libredb/provider-sdk/net";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { boundedChild } from "../helpers/node-child";

interface Deps {
  readonly createTextTransport: typeof createTextTransport;
  readonly httpOrigin: typeof httpOrigin;
  readonly REFUSED_LOOPBACK_PORT: typeof REFUSED_LOOPBACK_PORT;
  readonly http: typeof http;
  readonly tcp: typeof tcp;
}

/** By case: what the request behind the failed one was answered, or how often the transport dialled. */
type Report = Readonly<Record<string, unknown>>;

async function runCase(deps: Deps, name: string): Promise<Report> {
  const { createTextTransport, httpOrigin, REFUSED_LOOPBACK_PORT, http, tcp } = deps;
  const refusal = (message: string) => new Error(message);
  let arrived = Promise.withResolvers<void>();
  const server = http.createServer((request, response) => {
    switch (request.url) {
      case "/held":
        break;
      case "/begun":
        response.writeHead(200, { "content-length": "4" });
        response.write("ab");
        break;
      case "/cut":
        response.writeHead(200, { "content-length": "4" });
        response.write("ab", () => response.destroy());
        break;
      case "/gone":
        request.socket.destroy();
        break;
      case "/large":
        response.end("x".repeat(2_000));
        break;
      case "/moved":
        response.writeHead(302, { location: "/" });
        response.end("moved");
        break;
      case "/encoded":
        response.writeHead(200, { "content-encoding": "gzip" });
        response.end("x");
        break;
      case "/switched":
        response.writeHead(101, { connection: "upgrade", upgrade: "other" });
        response.end();
        break;
      default:
        response.end("ok");
    }
    arrived.resolve();
  });
  let dialled = 0;
  let fault: "refused lookup" | "closed port" | undefined;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  // The connection goes through here, so that one test can end it before a byte is answered.
  const gate = tcp.createServer((socket) => {
    socket.on("error", () => {});
    if (fault === "closed port") return void socket.destroy();
    const inner = tcp.connect(port, "127.0.0.1");
    inner.on("error", () => {});
    socket.pipe(inner).pipe(socket);
    socket.on("close", () => inner.destroy());
    inner.on("close", () => socket.destroy());
  });
  await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", () => resolve()));
  const { port: gatePort } = gate.address() as { port: number };
  const lookup = (_host: string, options: { all?: boolean }, callback: (...answer: unknown[]) => void): void => {
    dialled += 1;
    if (fault === "refused lookup") callback(new Error("refused"));
    else if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  const open = (to = gatePort) =>
    createTextTransport({
      origin: httpOrigin("http", "db.test", to, refusal),
      tls: null,
      maxSockets: 1,
      headers: {},
      lookup: (() => lookup) as unknown as LookupSource,
      failures: { refusal, failure: (_kind, message) => new Error(message), unreachable: refusal },
    });
  const send = (
    transport: ReturnType<typeof open>,
    path: string,
    signal = new AbortController().signal,
    to = gatePort,
  ) =>
    transport.request({ method: "GET", url: `http://db.test:${to}${path}`, signal, maxResponseBytes: 1_000 }).then(
      ({ text }) => text,
      () => "failed",
    );
  const report: Record<string, unknown> = {};

  if (name === "the next in line") {
    for (const path of ["/cut", "/gone", "/large", "/moved", "/encoded", "/switched"]) {
      const transport = open();
      const failed = send(transport, path);
      const next = send(transport, "/next");
      // oxlint-disable-next-line no-await-in-loop -- one transport after the other.
      report[path] = [await failed, await next];
      transport.close();
    }
    for (const kind of ["refused lookup", "closed port"] as const) {
      const transport = open();
      fault = kind;
      const failed = send(transport, "/first");
      const next = failed.then((answer) => ((fault = undefined), answer)).then(() => send(transport, "/next"));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      report[kind] = [await failed, await next];
      transport.close();
    }
    for (const path of ["/held", "/begun", "at once"]) {
      const transport = open();
      const stop = new AbortController();
      arrived = Promise.withResolvers<void>();
      const failed = send(transport, path, stop.signal);
      const next = send(transport, "/next");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (path !== "at once") await arrived.promise;
      stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      report[`cancelled: ${path}`] = [await failed, await next];
      transport.close();
    }
  } else {
    // How often the transport dials, once an Agent that holds a request had the time to: Bun's takes a second.
    const dials = async (): Promise<number> => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return dialled;
    };
    for (const [what, path, isConnected] of [
      ["not connected yet", "/held", false],
      ["sent", "/held", true],
      ["answered up to the middle of its body", "/begun", true],
    ] as const) {
      const transport = open();
      const stop = new AbortController();
      dialled = 0;
      arrived = Promise.withResolvers<void>();
      const requests = [send(transport, path, stop.signal), send(transport, "/next")];
      // The listener has the request then, and a moment later the client has what was answered of it.
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (isConnected) await arrived.promise.then(() => new Promise((resolve) => setTimeout(resolve, 100)));
      stop.abort();
      transport.close();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answers = await Promise.all(requests);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      report[what] = { answers, dialled: await dials() };
    }
    // The moment is a matter of chance here, so there are many.
    dialled = 0;
    const answers = await Promise.all(
      Array.from({ length: 200 }, async () => {
        const transport = open(REFUSED_LOOPBACK_PORT);
        const sent = [1, 2, 3].map(() => send(transport, "/", undefined, REFUSED_LOOPBACK_PORT));
        void sent[0]!.then(() => transport.close());
        return Promise.all(sent);
      }),
    );
    report["refused by the host"] = { answers: [...new Set(answers.flat())], dialled: await dials() };
  }
  server.closeAllConnections();
  server.close();
  gate.close();
  return report;
}

const child = boundedChild({
  label: "slot-after-failure",
  imports: [
    { from: join(import.meta.dir, "../../src/net/index.ts"), names: ["createTextTransport", "httpOrigin"] },
    { from: join(import.meta.dir, "../../src/testing/refused-port.ts"), names: ["REFUSED_LOOPBACK_PORT"] },
    { from: "node:http", defaultAs: "http" },
    { from: "node:net", defaultAs: "tcp" },
  ],
  runCase,
  heapLimitMiB: 256,
  timeoutMs: 20_000,
});
beforeAll(() => child.build(), 30_000);
afterAll(() => child.remove());

const IN_BUN: Deps = { createTextTransport, httpOrigin, REFUSED_LOOPBACK_PORT, http, tcp };

describe.each([
  ["this Bun process", (name: string) => runCase(IN_BUN, name)],
  ["a Node child", (name: string) => child.run<Report>(name)],
] as const)("in %s", (_runtime, run) => {
  test("the request in line behind one that failed is sent, however that one failed", async () => {
    const passed = ["failed", "ok"];
    expect(await run("the next in line")).toEqual({
      "/cut": passed,
      "/gone": passed,
      "/large": passed,
      "/moved": passed,
      "/encoded": passed,
      "/switched": passed,
      "refused lookup": passed,
      "closed port": passed,
      "cancelled: /held": passed,
      "cancelled: /begun": passed,
      "cancelled: at once": passed,
    });
  }, 25_000);

  test("a transport that is closed right behind a cancel or a failure dials for no request that waited", async () => {
    const once = { answers: ["failed", "failed"], dialled: 1 };
    expect(await run("closed behind it")).toEqual({
      "not connected yet": once,
      sent: once,
      "answered up to the middle of its body": once,
      "refused by the host": { answers: ["failed"], dialled: 200 },
    });
  }, 25_000);
});
