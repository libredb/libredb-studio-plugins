/**
 * The endpoint a Prometheus connection gets (#1085 S1, section 3.6): what `prometheusConnection` reads from an open's
 * context, before any sender exists.
 *
 * A host or a port carrying URL syntax is refused with the SDK's own refusal (`httpOrigin`), built as the package's
 * `DatabaseConfigError`, and the refusal repeats nothing of the value. "Before any request" is measured on a real local
 * server: each refused value is built so that a URL assembled by string concatenation WOULD reach that server, because
 * its authority is the server's own `127.0.0.1:<port>`, and each refusal test measures that claim beside its zero, so a
 * zero means refused rather than misrouted. The refusal is compared with what the SDK itself answers for the same
 * input, never with a copied sentence.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { httpOrigin } from "@libredb/provider-sdk/net";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { PROMETHEUS_NEEDS_A_HOST, prometheusConnection } from "../../src/connection-options";
import { connectionHeaders, createHttpTransport, RESPONSE_BYTE_CAP } from "../../src/http-transport";
import { DatabaseConfigError } from "../../src/kinds";
import { createRequestSender } from "../../src/send";
import { passThroughEgress } from "../helpers/egress";

/** Where a string-concatenated URL would put each smuggled suffix: a path, a query, a fragment. */
const SMUGGLED: Readonly<Record<string, string>> = {
  "a path": "/api/v1/admin/tsdb/delete_series",
  "a query": "?match[]=up",
  "a fragment": "#smuggled",
};

interface Hit {
  readonly method: string;
  readonly url: string;
  readonly host: string;
}

let server: Server;
let port: number;
let hits: Hit[];

/** The build information and an instant query's answer, as the server sends them; a 404 for any other path. */
const ANSWERS: ReadonlyMap<string, string> = new Map([
  ["GET /api/v1/status/buildinfo", '{"status":"success","data":{"version":"3.13.3","revision":"","branch":""}}'],
  ["POST /api/v1/query", '{"status":"success","data":{"resultType":"vector","result":[]}}'],
]);

function record(request: IncomingMessage, response: ServerResponse): void {
  hits.push({ method: request.method ?? "", url: request.url ?? "", host: request.headers.host ?? "" });
  request.resume();
  const answer = ANSWERS.get(`${request.method} ${request.url}`);
  if (answer === undefined) {
    response.writeHead(404);
    response.end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(answer);
}

beforeEach(async () => {
  hits = [];
  server = createServer(record);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** What the SDK itself says about this host and port; a failed test if it accepts them. */
function sdkRefusal(host: unknown, givenPort: unknown): string {
  try {
    httpOrigin("http", host, givenPort, (message) => new Error(message));
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the SDK's origin builder accepted a value this test expects it to refuse");
}

/** What `prometheusConnection` threw for `connection`; a failed test if it answered. */
function refusalOf(connection: Record<string, unknown>): Error {
  try {
    prometheusConnection({ connection: connection as never });
  } catch (error) {
    return error as Error;
  }
  throw new Error("prometheusConnection answered where it should have refused");
}

/**
 * The control beside each zero below, one that must match: the URL a concatenating endpoint would build from the same
 * host and port reaches this server and no other.
 */
async function expectConcatenationReachesThisServer(host: string, givenPort: string | number): Promise<void> {
  const concatenated = `http://${host}:${givenPort}/api/v1/status/buildinfo`;
  await fetch(concatenated).then(
    (response) => response.body?.cancel(),
    () => undefined,
  );
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.every((hit) => hit.host === `127.0.0.1:${port}`)).toBe(true);
}

describe("the default endpoint, against a real server", () => {
  test("a valid host and port connect, and a query reaches that server's /api/v1/query", async () => {
    const options = prometheusConnection({ connection: { host: "127.0.0.1", port } });
    const sender = createRequestSender({
      origin: options.origin,
      tls: options.tls,
      headers: connectionHeaders(options.credentials),
      socketEgress: passThroughEgress(),
    });
    try {
      const transport = createHttpTransport({
        send: sender.send,
        sendInParts: sender.sendInParts,
        endpoint: options.endpoint,
        requestTimeoutMs: 10_000,
        maxResponseBytes: RESPONSE_BYTE_CAP,
      });
      await transport.buildInfo();
      await transport.query("up", { timeoutMs: 10_000, seriesLimit: 500 });
    } finally {
      sender.close();
    }

    // The recorder's own control: it does see a connection that is let through.
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.host === `127.0.0.1:${port}`)).toBe(true);
    expect(hits.at(-1)).toEqual({ method: "POST", url: "/api/v1/query", host: `127.0.0.1:${port}` });
  });

  test.each(Object.keys(SMUGGLED))(
    "refuses a host carrying %s before any request, and does not repeat it",
    async (carrying) => {
      const host = `127.0.0.1:${port}${SMUGGLED[carrying]}`;

      const refusal = refusalOf({ host, port });

      expect(refusal).toBeInstanceOf(DatabaseConfigError);
      expect(refusal.message).toBe(sdkRefusal(host, port));
      expect(refusal.message).not.toContain(SMUGGLED[carrying]);
      expect(refusal.message).not.toContain(host);
      expect(hits).toEqual([]);
      await expectConcatenationReachesThisServer(host, port);
    },
  );

  test.each(Object.keys(SMUGGLED))(
    "refuses a port carrying %s before any request, and does not repeat it",
    async (carrying) => {
      // Typed as a number, but a connection arrives as JSON from the store, a seed or the API.
      const smuggled = `${port}${SMUGGLED[carrying]}`;

      const refusal = refusalOf({ host: "127.0.0.1", port: smuggled });

      expect(refusal).toBeInstanceOf(DatabaseConfigError);
      expect(refusal.message).toBe(sdkRefusal("127.0.0.1", smuggled));
      expect(refusal.message).not.toContain(SMUGGLED[carrying]);
      expect(refusal.message).not.toContain(smuggled);
      expect(hits).toEqual([]);
      await expectConcatenationReachesThisServer("127.0.0.1", smuggled);
    },
  );

  test("a connection with no host is refused by name before any request", () => {
    for (const connection of [{ port: 9090 }, { host: "", port: 9090 }]) {
      const refusal = refusalOf(connection);
      expect(refusal).toBeInstanceOf(DatabaseConfigError);
      expect(refusal.message).toBe(PROMETHEUS_NEEDS_A_HOST);
    }
    expect(PROMETHEUS_NEEDS_A_HOST).toBe("A Prometheus connection needs a host");
  });
});

describe("the default endpoint builds the configured origin", () => {
  test("an absent port is the declared default, 9090", () => {
    const options = prometheusConnection({ connection: { host: "prometheus.test" } });

    expect(options.origin).toEqual({ scheme: "http", host: "prometheus.test", port: 9090 });
    expect(options.endpoint.url("/api/v1/query").origin).toBe("http://prometheus.test:9090");
  });

  test.each(["::1", "[::1]"])("the IPv6 literal %p is addressed in brackets", (host) => {
    const options = prometheusConnection({ connection: { host } });

    expect(options.endpoint.url("/api/v1/query").origin).toBe("http://[::1]:9090");
    expect(options.endpoint.url("/api/v1/query", new URLSearchParams([["match[]", "up"]])).href).toBe(
      "http://[::1]:9090/api/v1/query?match%5B%5D=up",
    );
  });
});

describe("the default endpoint takes its scheme from the TLS panel", () => {
  test.each([
    ["require", "https://prometheus.test:9443"],
    ["disable", "http://prometheus.test:9443"],
  ] as const)("ssl.mode %p addresses %p", (mode, origin) => {
    const options = prometheusConnection({ connection: { host: "prometheus.test", port: 9443 }, tls: { mode } });

    expect(options.endpoint.url("/api/v1/query").origin).toBe(origin);
    expect(options.origin.scheme).toBe(mode === "disable" ? "http" : "https");
    expect(options.tls === null).toBe(mode === "disable");
  });
});

describe("the credentials", () => {
  test("the user and the password are read as the connection holds them, an empty one as unset", () => {
    const user = `reader-${randomUUID()}`;
    const secret = randomUUID();

    expect(
      prometheusConnection({ connection: { host: "prometheus.test", user, password: secret } }).credentials,
    ).toEqual({ user, password: secret });
    expect(
      prometheusConnection({ connection: { host: "prometheus.test", user: "", password: "" } }).credentials,
    ).toEqual({});
    expect(prometheusConnection({ connection: { host: "prometheus.test" } }).credentials).toEqual({});
  });

  test.each([
    ["user", "The user name must be text."],
    ["password", "The password or token must be text."],
  ] as const)("a %s that is not text is refused naming the field, never the value", (field, sentence) => {
    const [value] = crypto.getRandomValues(new Uint32Array(1)) as unknown as [number];

    const refusal = refusalOf({ host: "prometheus.test", [field]: value });

    expect(refusal).toBeInstanceOf(DatabaseConfigError);
    expect(refusal.message).toBe(sentence);
    expect(refusal.message).not.toContain(String(value));
  });

  test("the far end of an SSH tunnel is carried, without brackets, for the sentences that name it", () => {
    const tunnelled = prometheusConnection({
      connection: { host: "127.0.0.1", port: 41_001 },
      tunnelFarEnd: { host: "[fd00::5]", port: 9090 },
    });

    expect(tunnelled.tunnelFarEnd).toBe("fd00::5");
    expect(prometheusConnection({ connection: { host: "prometheus.test" } }).tunnelFarEnd).toBeUndefined();
  });
});

const PREFIX_FORM =
  "Path prefix starts with / and takes a plain path such as /prometheus: no empty, . or .. segment, no space, %, ? or #. Nothing was sent.";
const TENANT_FORM =
  "Tenant takes letters, digits and ! - _ . * ' ( ), at most 150 of them and never . or .. alone, and | between at most 32 tenants. Nothing was sent.";

/** The rule the manifest states for a field, which the dialog holds a value to before it is saved. */
function ruleOf(field: string): { readonly pattern: RegExp; readonly sentence: string } {
  const rule = manifest.engines[0].connection.fieldRules.find((candidate) => candidate.field === field);
  if (rule === undefined) throw new Error(`the manifest states no rule for ${field}`);
  return { pattern: new RegExp(rule.format.pattern.source, rule.format.pattern.flags), sentence: rule.format.sentence };
}

describe("the path prefix", () => {
  const built = (apiPath: string | undefined, pathname: string, query?: URLSearchParams): string =>
    prometheusConnection({
      connection: { host: "prometheus.test", ...(apiPath === undefined ? {} : { apiPath }) },
    }).endpoint.url(pathname, query).href;

  test.each([
    [undefined, ""],
    ["", ""],
    ["/prometheus", "/prometheus"],
    ["/prometheus/", "/prometheus"],
    ["/a/b", "/a/b"],
    ["/api/prom", "/api/prom"],
    ["/select/0/v1.2~x_y-z", "/select/0/v1.2~x_y-z"],
    ["/..a/.b", "/..a/.b"],
  ])("%p stands in front of every path as %p, a probe's included", (apiPath, prefix) => {
    const origin = "http://prometheus.test:9090";
    expect(built(apiPath, "/-/ready")).toBe(`${origin}${prefix}/-/ready`);
    expect(built(apiPath, "/api/v1/series", new URLSearchParams([["match[]", "up"]]))).toBe(
      `${origin}${prefix}/api/v1/series?match%5B%5D=up`,
    );
    if (apiPath) expect(ruleOf("apiPath").pattern.test(apiPath)).toBe(true);
  });

  test.each([
    "prometheus",
    "/",
    "//",
    "//other.example",
    "/prometheus//",
    "/a//b",
    "/./a",
    "/a/.",
    "/a/..",
    "/../a",
    "/a/../b",
    "/a b",
    "/a%2e",
    "/a?x=1",
    "/a#x",
    "/a\\b",
    "/a\n",
    "/a@b",
    "http://other.example/a",
  ])("the form %j is refused before anything is sent, here and in the dialog, and not repeated", (apiPath) => {
    const refusal = refusalOf({ host: "prometheus.test", apiPath });

    expect(refusal).toBeInstanceOf(DatabaseConfigError);
    expect(refusal.message).toBe(PREFIX_FORM);
    expect(ruleOf("apiPath").pattern.test(apiPath)).toBe(false);
    expect(ruleOf("apiPath").sentence).toBe(PREFIX_FORM);
  });

  test("a prefix that is not text is refused by the same sentence", () => {
    expect(refusalOf({ host: "prometheus.test", apiPath: 7 }).message).toBe(PREFIX_FORM);
  });

  test.each(["/api/v1", "/prometheus/api/v1", "/prometheus/api/v1/"])(
    "%p holds the API's own path, which is said rather than sent twice",
    (apiPath) => {
      const refusal = refusalOf({ host: "prometheus.test", apiPath });

      expect(refusal).toBeInstanceOf(DatabaseConfigError);
      expect(refusal.message).toBe(
        "Path prefix takes what stands before /api/v1: leave that part out. Nothing was sent.",
      );
    },
  );
});

describe("the tenant", () => {
  const tenantOf = (tenant: string) => prometheusConnection({ connection: { host: "prometheus.test", tenant } }).tenant;

  test("is absent where the connection names none", () => {
    expect(prometheusConnection({ connection: { host: "prometheus.test" } })).not.toHaveProperty("tenant");
    expect(prometheusConnection({ connection: { host: "prometheus.test", tenant: "" } })).not.toHaveProperty("tenant");
  });

  test.each([
    "team-a",
    "team-a|team-b",
    "1",
    "!-_.*'()",
    "..a",
    "a.",
    "x".repeat(150),
    Array.from({ length: 32 }, (_, at) => `t${at}`).join("|"),
  ])("%p is carried as it is", (tenant) => {
    expect(tenantOf(tenant)).toBe(tenant);
    expect(ruleOf("tenant").pattern.test(tenant)).toBe(true);
  });

  test.each([
    "a b",
    " a",
    "a\r\nx: y",
    "a\n",
    "a/b",
    "a:b",
    "a,b",
    ".",
    "..",
    "a|..",
    ".|a",
    "|",
    "a|",
    "|a",
    "a||b",
    "\u00fc",
    "x".repeat(151),
    Array.from({ length: 33 }, (_, at) => `t${at}`).join("|"),
  ])("the form %j is refused before anything is sent, here and in the dialog, and not repeated", (tenant) => {
    const refusal = refusalOf({ host: "prometheus.test", tenant });

    expect(refusal).toBeInstanceOf(DatabaseConfigError);
    expect(refusal.message).toBe(TENANT_FORM);
    expect(ruleOf("tenant").pattern.test(tenant)).toBe(false);
    expect(ruleOf("tenant").sentence).toBe(TENANT_FORM);
  });

  test("a tenant that is not text is refused by the same sentence", () => {
    expect(refusalOf({ host: "prometheus.test", tenant: 7 }).message).toBe(TENANT_FORM);
  });
});
