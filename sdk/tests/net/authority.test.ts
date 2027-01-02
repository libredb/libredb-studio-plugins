/**
 * `authority` of both transports of `@libredb/provider-sdk/net`: the host and port a server behind a tunnel knows itself
 * by, written into the Host header while the socket, its lookup, the TLS identity and every sentence stay the origin's.
 *
 * The Host is read from the bytes a listener received, so what is held is what a server sees. The server name of the TLS
 * handshake is held in the Node.js child of `request-runtimes.test.ts` as well, since Node.js can take it from the Host.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { LookupFunction } from "node:net";
import {
  createByteTransport,
  createTextTransport,
  endpointUrl,
  httpOrigin,
  type SigningInput,
  type TransportConnectionOptions,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import { memoryByteTransport } from "@libredb/provider-sdk/testing";
import { closeAll, httpListener, httpsListener, jsonAnswer, rawListener } from "../helpers/net-fixtures";
import { ADDRESS_IDENTITY, makeNetTlsMaterial, NAME_IDENTITY, type NetTlsMaterial } from "../helpers/tls-material";

class CallerRefusal extends Error {}

const failures: TransportFailures = {
  refusal: (message) => new CallerRefusal(message),
  failure: (kind, message) => new Error(`${kind}: ${message}`),
  unreachable: (endpoint) => new Error(`unreachable ${endpoint}`),
};

/** The local end of a tunnel, by a name so that the lookup is seen; the stated lookup answers 127.0.0.1. */
const LOCAL_END = "tunnel.test";
const FAR_END = { host: "Far.Example.org", port: 9443 };
const INVALID_AUTHORITY =
  "Invalid authority: expected the host and the port the server behind this connection knows itself by";

const asked: string[] = [];
const lookup = ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
  asked.push(`socket ${hostname}`);
  if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
}) as unknown as LookupFunction;

type Extra = Partial<Pick<TransportConnectionOptions, "authority" | "tls" | "headers">> & {
  readonly signer?: { readonly headerNames: readonly string[]; sign(input: SigningInput): Record<string, string> };
};

function connection(port: number, extra: Extra, dialled: string = LOCAL_END) {
  return {
    origin: httpOrigin(extra.tls ? "https" : "http", dialled, port, failures.refusal),
    tls: null,
    maxSockets: 1,
    headers: { "x-connection": "c" },
    lookup: (host: string) => {
      asked.push(`source ${host}`);
      return lookup;
    },
    failures,
    ...extra,
  };
}

/**
 * An IPv6 address and where its listener binds. The IPv4-mapped form needs no IPv6 on the machine, and is refused on
 * Windows, where an IPv6 socket reaches no IPv4 address unless it is told to (EADDRNOTAVAIL).
 */
const IPV6 =
  process.platform === "win32" ? { dialled: "::1", bound: "::1" } : { dialled: "::ffff:127.0.0.1", bound: "127.0.0.1" };

/** One GET of `/a?b=c` on each transport, by the transport's name. */
const GETS = {
  text: async (port: number, extra: Extra, dialled?: string) => {
    const options = connection(port, extra, dialled);
    const transport = createTextTransport(options);
    const url = endpointUrl(options.origin, "/a", failures.refusal, new URLSearchParams("b=c"));
    try {
      await transport.request({ method: "GET", url, signal: AbortSignal.timeout(5000), maxResponseBytes: 1024 });
    } finally {
      transport.close();
    }
  },
  bytes: async (port: number, extra: Extra, dialled?: string) => {
    const transport = createByteTransport(connection(port, extra, dialled));
    try {
      await transport.request({
        method: "GET",
        target: { path: "/a", query: "b=c" },
        signal: AbortSignal.timeout(5000),
        maxResponseBytes: 1024,
      });
    } finally {
      transport.close();
    }
  },
} as const;
const TRANSPORTS = ["text", "bytes"] as const;

let material: NetTlsMaterial;
beforeAll(() => {
  material = makeNetTlsMaterial();
}, 30_000);

afterEach(async () => {
  asked.length = 0;
  await closeAll();
});

const answered = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
const redirected = Buffer.from("HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\n\r\n");

describe.each(TRANSPORTS)("the authority of the %s transport", (name) => {
  test("it is the Host the server receives, and the socket and its lookup stay the origin's", async () => {
    const listener = await rawListener(() => ({ bytes: answered, end: true }));
    await GETS[name](listener.port, { authority: FAR_END });
    const lines = listener.requests[0]!.lines;
    expect(lines[0]).toBe("GET /a?b=c HTTP/1.1");
    expect(lines.filter((line) => /^host:/i.test(line)).map((line) => line.toLowerCase())).toEqual([
      "host: far.example.org:9443",
    ]);
    expect(asked).toEqual([`source ${LOCAL_END}`, `socket ${LOCAL_END}`]);
  });

  test("without it, or with undefined, the request is written as before, byte for byte", async () => {
    const listener = await rawListener(() => ({ bytes: answered, end: true }));
    await GETS[name](listener.port, {});
    await GETS[name](listener.port, { authority: undefined });
    const [absent, unstated] = listener.requests.map(({ lines }) => lines);
    // In its spelling too: the text transport leaves the header to node:http, and the byte transport writes it itself.
    expect(absent!.filter((line) => /^host:/i.test(line))).toEqual([
      `${name === "text" ? "Host" : "host"}: ${LOCAL_END}:${listener.port}`,
    ]);
    expect(unstated).toEqual(absent!);
  });

  test("with it, the Host is the one line that differs", async () => {
    const listener = await rawListener(() => ({ bytes: answered, end: true }));
    await GETS[name](listener.port, {});
    await GETS[name](listener.port, { authority: FAR_END });
    const [without, stated] = listener.requests.map(({ lines }) => lines.filter((line) => !/^host:/i.test(line)));
    expect(stated!.toSorted()).toEqual(without!.toSorted());
  });

  test.each([
    [
      "the scheme's own port is left out, as a client that dials the server writes it",
      { host: "far.example.org", port: 80 },
      "far.example.org",
    ],
    ["another scheme's port is written", { host: "far.example.org", port: 443 }, "far.example.org:443"],
    ["an IPv6 address stands in brackets", { host: "2001:DB8::1", port: 9443 }, "[2001:db8::1]:9443"],
  ])("%s", async (_label, authority, host) => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    await GETS[name](listener.port, { authority });
    expect(listener.seen.map(({ headers }) => headers.host)).toEqual([host]);
  });

  test("a signer is handed the Host that is sent", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const inputs: SigningInput[] = [];
    const signer = {
      headerNames: ["authorization"],
      sign: (input: SigningInput) => {
        inputs.push(input);
        return { authorization: "signed" };
      },
    };
    await GETS[name](listener.port, { authority: FAR_END, signer });
    expect(listener.seen.map(({ headers }) => headers.host)).toEqual(["far.example.org:9443"]);
    expect(inputs.map(({ host, headers }) => [host, headers.host])).toEqual([
      ["far.example.org:9443", "far.example.org:9443"],
    ]);
  });

  test("the certificate and the server name are the TLS identity's, whatever the authority says", async () => {
    const far = await httpsListener(material.byName, jsonAnswer(200, "{}"));
    const tls = { rejectUnauthorized: true, ca: Buffer.from(material.ca), identity: NAME_IDENTITY };
    await GETS[name](far.port, { tls, authority: { host: "other.example.org", port: 443 } });
    expect(far.seen.map(({ headers, servername }) => [headers.host, servername])).toEqual([
      ["other.example.org", NAME_IDENTITY],
    ]);
    const wrong = { ...tls, identity: "other.example.org" };
    const refused = await GETS[name](far.port, { tls: wrong, authority: { host: NAME_IDENTITY, port: 443 } }).then(
      () => null,
      (error: Error) => error.message,
    );
    expect(refused).toStartWith("tls: ");
    expect(far.seen.length).toBe(1);
  });

  test.each([
    ["a name", LOCAL_END, LOCAL_END, "127.0.0.1"],
    ["an address", "127.0.0.1", false, "127.0.0.1"],
    ["an IPv6 address", IPV6.dialled, false, IPV6.bound],
  ] as const)(
    "beside an identity that is an address, the server name stays the origin's, which is %s",
    async (_label, dialled, sent, bound) => {
      const far = await httpsListener(material.byAddress, jsonAnswer(200, "{}"), bound);
      const tls = { rejectUnauthorized: true, ca: Buffer.from(material.ca), identity: ADDRESS_IDENTITY };
      await GETS[name](far.port, { tls }, dialled);
      await GETS[name](far.port, { tls, authority: FAR_END }, dialled);
      expect(far.seen.map(({ servername }) => servername)).toEqual([sent, sent]);
    },
  );

  test("a redirect's sentence names the origin and never the authority", async () => {
    const listener = await rawListener(() => ({ bytes: redirected, end: true }));
    const message = await GETS[name](listener.port, { authority: FAR_END }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(message).toBe(
      `redirect: The server answered HTTP 302, a redirect to http://${LOCAL_END}:${listener.port}, and redirects are not followed`,
    );
  });

  test.each([
    ["null", null],
    ["a text", "far.example.org:9443"],
    ["no port", { host: "far.example.org" }],
    ["no host", { port: 9443 }],
    ["a port as text", { host: "far.example.org", port: "9443" }],
    ["port 0", { host: "far.example.org", port: 0 }],
    ["a port over 65535", { host: "far.example.org", port: 65536 }],
    ["an empty host", { host: "", port: 9443 }],
    ["a host with a port", { host: "far.example.org:1", port: 9443 }],
    ["a host with a path", { host: "far.example.org/x", port: 9443 }],
    ["a host with user information", { host: "a@far.example.org", port: 9443 }],
    ["a host with a line break", { host: "far.example.org\r\nx-other: 1", port: 9443 }],
  ])(
    "%s is refused when the transport is built, in the caller's error and without its value",
    async (_label, given) => {
      const extra = { authority: given } as unknown as Extra;
      const error = await GETS[name](1, extra).then(
        () => null,
        (raised: unknown) => raised,
      );
      expect(error).toBeInstanceOf(CallerRefusal);
      expect((error as Error).message).toBe(INVALID_AUTHORITY);
      expect(asked).not.toContain(`socket ${LOCAL_END}`);
    },
  );

  test("it is read once, so a getter cannot send another than was checked", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    let reads = 0;
    const authority = {
      get host() {
        reads += 1;
        return reads === 1 ? "far.example.org" : "other.example.org/x";
      },
      port: 9443,
    };
    await GETS[name](listener.port, { authority });
    expect({ reads, host: listener.seen[0]?.headers.host }).toEqual({ reads: 1, host: "far.example.org:9443" });
  });
});

test("the memory byte transport writes the same Host", async () => {
  const hosts: (string | undefined)[] = [];
  const transport = memoryByteTransport(connection(9000, { authority: FAR_END }), ({ headers }) => {
    hosts.push(headers.host);
    return { status: 200 };
  });
  await transport.request({
    method: "GET",
    target: { path: "/a", query: "" },
    signal: AbortSignal.timeout(5000),
    maxResponseBytes: 1024,
  });
  transport.close();
  expect(hosts).toEqual(["far.example.org:9443"]);
});
