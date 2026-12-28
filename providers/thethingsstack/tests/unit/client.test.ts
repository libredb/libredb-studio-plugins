/**
 * The one module that sends a request, against a real socket: what it sends, how it bounds an answer, and what each
 * failure becomes. The key is in every request's header, so each server answer here tries to bring it back.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient, type RequestBounds } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { AbsentRecordError, ThethingsstackError } from "../../src/errors";
import { SERVER_PAGE_LIMIT, requestTarget } from "../../src/routes";
import { API_KEY } from "../helpers/api-key";
import { passThroughEgress } from "../helpers/egress";
import { capturedRefusal } from "../helpers/captures";
import { errorAnswer, type FakeServer, fakeServer, type Handler } from "../helpers/fake-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DEVICE = "/applications/app1/devices/otaa-1";
const IDS = { application: "app1", device: "otaa-1", gateway: "gw1" };

function bounds(timeoutMs = 5_000, signal: AbortSignal = new AbortController().signal): RequestBounds {
  return { signal, timeoutMs };
}

function clientAt(port: number, fields: Record<string, unknown> = {}): Client {
  const options = readConnectionOptions({
    connection: { host: "127.0.0.1", port, password: API_KEY, ...fields } as never,
  });
  const client = createClient(options, passThroughEgress());
  cleanups.push(() => client.close());
  return client;
}

async function serving(answers: Record<string, Handler>): Promise<{ server: FakeServer; client: Client }> {
  const server = await fakeServer(answers);
  cleanups.push(() => server.close());
  return { server, client: clientAt(server.port) };
}

async function failure(work: Promise<unknown>): Promise<ThethingsstackError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(ThethingsstackError);
    expect((error as Error).message).not.toContain(API_KEY);
    expect((error as Error).message).not.toContain(API_KEY.split(".")[2] as string);
    return error as ThethingsstackError;
  }
  throw new Error("nothing failed");
}

describe("a request", () => {
  test("is a GET of the route with the key as a bearer header and in no URL", async () => {
    const { server, client } = await serving({ [DEVICE]: { body: { ids: { device_id: "otaa-1" } } } });
    const { body, total } = await client.read("device", IDS, bounds());
    expect(body).toEqual({ ids: { device_id: "otaa-1" } });
    expect(total).toBeNull();
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request?.method).toBe("GET");
    expect(request?.pathname).toBe(`/api/v3${DEVICE}`);
    expect(request?.authorization).toBe(`Bearer ${API_KEY}`);
    expect(decodeURIComponent(String(request?.params))).not.toContain("NNSXS");
  });

  test("goes below the path prefix of a proxy", async () => {
    const server = await fakeServer({ "/lora/api/v3/applications/app1": { body: { name: "Field" } } });
    cleanups.push(() => server.close());
    const { body } = await clientAt(server.port, { apiPath: "/lora" }).read("application", IDS, bounds());
    expect(body).toEqual({ name: "Field" });
  });

  test("a list answers the server's total from its header", async () => {
    const { client } = await serving({
      "/applications": { headers: { "x-total-count": "17" }, body: { applications: [] } },
    });
    const page = { limit: 1, page: 1, order: "application_id" };
    expect((await client.read("applications", {}, bounds(), page)).total).toBe(17);
  });

  test("a total that is no number is no total", async () => {
    const { client } = await serving({ "/applications": { headers: { "x-total-count": "many" } } });
    const page = { limit: 1, page: 1, order: "application_id" };
    expect((await client.read("applications", {}, bounds(), page)).total).toBeNull();
  });

  test("an answer leaves the client without its secret members", async () => {
    const { client } = await serving({ [DEVICE]: { body: { name: "x", root_keys: { app_key: { key: "K" } } } } });
    expect((await client.read("device", IDS, bounds())).body).toEqual({ name: "x" });
  });

  test("the Identity Server's routes go to its host and the others to the main one", async () => {
    const answers = { "/gateways/gw1": {}, "/gs/gateways/gw1/connection/stats": {} };
    const server = await fakeServer(answers);
    cleanups.push(() => server.close());
    const egress = passThroughEgress();
    const options = readConnectionOptions({
      connection: { host: "127.0.0.1", identityServerHost: "localhost", port: server.port, password: API_KEY } as never,
    });
    const client = createClient(options, egress);
    cleanups.push(() => client.close());
    expect(egress.asked).toEqual(["127.0.0.1", "localhost"]);
    await client.read("gatewayConnection", IDS, bounds());
    expect(egress.resolved).toEqual([]);
    await client.read("gateway", IDS, bounds()).catch(() => undefined);
    expect(egress.resolved).toEqual(["localhost"]);
  });
});

describe("who the key is", () => {
  test("reads the rights around the drop, and hands on nothing else of the answer", async () => {
    const { client } = await serving({
      "/auth_info": {
        body: {
          api_key: {
            api_key: { id: "ID", rights: ["RIGHT_APPLICATION_INFO"], key: "SECRET" },
            entity_ids: { application_ids: { application_id: "app1" } },
          },
        },
      },
    });
    const info = await client.authInfo(bounds());
    expect(info).toEqual({
      entity: { kind: "application", id: "app1" },
      rights: new Set(["RIGHT_APPLICATION_INFO"]),
      isAdmin: false,
    });
  });

  test("an answer that names no key's owner is refused", async () => {
    const { client } = await serving({ "/auth_info": { body: {} } });
    const error = await failure(client.authInfo(bounds()));
    expect(error.kind).toBe("authentication");
    expect(error.message).toContain("did not recognise this as an API key");
  });
});

describe("what the server refuses", () => {
  const refused = async (answer: Handler, path = DEVICE, route: "device" | "networkDevice" = "device") => {
    const { server, client } = await serving({ [path]: answer });
    const error = await failure(client.read(route, IDS, bounds()));
    // Whatever came back, the request was sent once.
    expect(server.requests).toHaveLength(1);
    return error;
  };

  test.each([
    [400, "pkg/auth:token"],
    [401, "pkg/identityserver:api_key_not_found"],
    [401, "pkg/identityserver:invalid_authorization"],
    [401, "pkg/identityserver:unauthenticated"],
  ])("%d %s is a key the server did not accept", async (status, name) => {
    const error = await refused(errorAnswer(status, name));
    expect(error.kind).toBe("authentication");
    expect(error.message).toContain("did not accept this API key");
    expect(error.message).toContain(name);
  });

  test.each([
    ["no such device", "query", "Not found: end device nope of application app1."],
    ["no such application", "query", "Not found: application nope."],
    ["no such gateway", "query", "Not found: gateway nope."],
    ["another application", "permission", "This API key may not read this. ("],
    ["a missing right", "permission", "This API key may not read this. It lacks RIGHT_APPLICATION_DEVICES_READ."],
    ["a missing right in the Network Server", "permission", "It lacks RIGHT_APPLICATION_DEVICES_READ."],
    ["another kind of key", "permission", "This API key may not read this. ("],
    ["a gateway's connection", "permission", "This API key may not read this. ("],
    ["a key of another form", "authentication", "The Things Stack did not accept this API key"],
    ["an unknown key", "authentication", "The Things Stack did not accept this API key"],
  ] as const)("what the real server answers to %s", async (what, kind, sentence) => {
    const { route, ids, status, body } = capturedRefusal(what);
    const page = route === "devices" ? { limit: 10, page: 1, order: "device_id" } : undefined;
    const { pathname } = requestTarget(route, ids, page);
    const { client } = await serving({ [pathname.replace("/api/v3", "")]: { status, body } });
    const work = route === "authInfo" ? client.authInfo(bounds()) : client.read(route, ids, bounds(), page);
    const error = await failure(work);
    expect(error.kind).toBe(kind);
    expect(error.message).toContain(sentence);
    expect(error.message).toMatch(/correlation id [0-9a-f]{32}/);
  });

  test("a key of another form that the server refused is shown the documented form", async () => {
    const { server } = await serving({ [DEVICE]: errorAnswer(400, "pkg/auth:token") });
    const client = clientAt(server.port, { password: "other_key_form" });
    const error = await failure(client.read("device", IDS, bounds()));
    expect(error.message).toContain("NNSXS.<key id>.<secret>");
    expect(error.message).not.toContain("other_key_form");
  });

  test("a missing right is named", async () => {
    const name = "pkg/auth/rights:insufficient_application_rights";
    const error = await refused(errorAnswer(403, name, { missing: ["RIGHT_APPLICATION_DEVICES_READ"], uid: "app1" }));
    expect(error.kind).toBe("permission");
    expect(error.message).toContain("It lacks RIGHT_APPLICATION_DEVICES_READ.");
    const unnamed = await refused(errorAnswer(403, "pkg/auth/rights:no_application_rights", { uid: "app1" }));
    expect(unnamed.message).toStartWith("This API key may not read this.");
    expect(unnamed.message).not.toContain("It lacks");
  });

  test("a record that is not there is named by the id that was asked for", async () => {
    const device = await refused(errorAnswer(404, "pkg/identityserver/store:end_device_not_found"));
    expect(device.kind).toBe("query");
    expect(device).not.toBeInstanceOf(AbsentRecordError);
    expect(device.message).toStartWith("Not found: end device otaa-1 of application app1.");
    const { client } = await serving({
      "/gateways/gw1": errorAnswer(404, "pkg/identityserver/store:gateway_not_found"),
      "/applications/app1": errorAnswer(404, "pkg/identityserver/store:application_not_found"),
    });
    expect((await failure(client.read("gateway", IDS, bounds()))).message).toStartWith("Not found: gateway gw1.");
    expect((await failure(client.read("application", IDS, bounds()))).message).toStartWith(
      "Not found: application app1.",
    );
  });

  test("a device missing from one server alone, and a gateway without a connection, are states of their own", async () => {
    const { client } = await serving({
      [`/ns${DEVICE}`]: errorAnswer(404, "pkg/redis:not_found"),
      [`/as${DEVICE}`]: errorAnswer(404, "pkg/redis:not_found"),
      "/gs/gateways/gw1/connection/stats": errorAnswer(404, "pkg/gatewayserver:not_connected"),
      [DEVICE]: errorAnswer(404, "pkg/redis:not_found"),
    });
    for (const route of ["networkDevice", "applicationDevice", "gatewayConnection"] as const) {
      expect(await failure(client.read(route, IDS, bounds()))).toBeInstanceOf(AbsentRecordError);
    }
    expect(await failure(client.read("device", IDS, bounds()))).not.toBeInstanceOf(AbsentRecordError);
  });

  test("a correlation id outside its form is left out", async () => {
    const answer = errorAnswer(400, "pkg/errors:validation");
    const [detail] = (answer.body as { details: Record<string, unknown>[] }).details;
    for (const text of ["free text of the server", "0123456789ABCDEF0123456789ABCDEF", 7]) {
      const body = { details: [{ ...detail, correlation_id: text }] };
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      const { message } = await refused({ status: 400, body });
      expect(message).toBe("The server refused the request (pkg/errors:validation).");
    }
  });

  test("another 400 names the server's error", async () => {
    const error = await refused(errorAnswer(400, "pkg/errors:validation"));
    expect(error.kind).toBe("query");
    expect(error.message).toContain("refused the request (pkg/errors:validation, correlation id 0123456789abcdef");
  });

  test.each([
    ["429 with the wait the server states", { "x-rate-limit-retry": "7" }, "Try again in 7 seconds."],
    ["429 with a wait of one second", { "x-rate-limit-retry": "1" }, "Try again in 1 second."],
    ["429 without a wait", {}, "Try again later."],
    ["429 with a wait that is no number", { "x-rate-limit-retry": API_KEY }, "Try again later."],
  ])("%s ends the read and is not sent again", async (_what, headers, says) => {
    const error = await refused({ ...errorAnswer(429, "pkg/ratelimit:exceeded"), headers });
    expect(error.kind).toBe("query");
    expect(error.message).toContain(says);
  });

  test("a server failure keeps its status", async () => {
    expect((await refused(errorAnswer(503, "pkg/cluster:peer_unavailable"))).message).toContain("HTTP 503");
    expect((await refused({ status: 502, body: "<html>bad gateway</html>" })).message).toContain("HTTP 502");
  });

  test("an address that is not The Things Stack is said to be one", async () => {
    const answers: Handler[] = [
      { status: 404, body: { code: 5, message: "Not Found" } },
      { status: 404, body: "<html>nginx</html>" },
      { status: 400, body: "Client sent an HTTP request to an HTTPS server." },
      { status: 200, body: "<html>hello</html>" },
      { status: 200, body: "[1,2]" },
      { status: 200, body: "null" },
      { status: 204, body: "" },
    ];
    for (const answer of answers) {
      const error = await refused(answer);
      expect(error.kind).toBe("connection");
      expect(error.message).toContain("not as The Things Stack");
      expect(error.message).not.toContain("nginx");
    }
  });

  test("a redirect is not followed and its target is not named", async () => {
    const location = `http://127.0.0.1:1/${API_KEY}`;
    const error = await refused({ status: 302, headers: { location }, body: "" });
    expect(error.kind).toBe("connection");
    expect(error.message).toContain("redirect");
    expect(error.message).not.toContain("127.0.0.1:1/");
  });

  test("the server's own text is never shown, and a name or a right that carries the key is withheld", async () => {
    const answer = errorAnswer(403, "pkg/auth/rights:insufficient_application_rights", {
      missing: [`RIGHT_${API_KEY}`, API_KEY, "RIGHT_APPLICATION_INFO"],
    });
    const error = await refused(answer);
    expect(error.message).toContain("It lacks RIGHT_APPLICATION_INFO.");
    expect(error.message).not.toContain("server text of");
    const { server } = await serving({ [DEVICE]: errorAnswer(400, "pkg/x:mistyped_key") });
    const client = clientAt(server.port, { password: "mistyped_key" });
    const named = await failure(client.read("device", IDS, bounds()));
    expect(named.message).not.toContain("mistyped_key");
  });
});

describe("the bounds", () => {
  test("an answer past the route's bytes is refused, not cut", async () => {
    const { client } = await serving({ [DEVICE]: { body: { description: "x".repeat(2 * 1_048_576) } } });
    const error = await failure(client.read("device", IDS, bounds()));
    expect(error.kind).toBe("byte-budget-refusal");
    expect(error.message).toContain("larger than 2 MiB");
  });

  test("an answer nested past the bound is refused", async () => {
    const { client } = await serving({ [DEVICE]: { body: `{"a":${"[".repeat(40)}${"]".repeat(40)}}` } });
    expect((await failure(client.read("device", IDS, bounds()))).message).toContain("not as The Things Stack");
  });

  test("a server that does not answer ends at the bound, and a caller who leaves ends it at once", async () => {
    const { client } = await serving({ [DEVICE]: () => undefined });
    const late = await failure(client.read("device", IDS, bounds(50)));
    expect(late.kind).toBe("timeout");
    const leaving = new AbortController();
    const read = failure(client.read("device", IDS, bounds(5_000, leaving.signal)));
    leaving.abort();
    expect((await read).kind).toBe("cancelled");
    expect((await failure(client.read("device", IDS, bounds(0)))).kind).toBe("timeout");
  });

  test("at most four requests are open at once", async () => {
    let open = 0;
    let most = 0;
    const { client } = await serving({
      [DEVICE]: (_request, response) => {
        open += 1;
        most = Math.max(most, open);
        setTimeout(() => {
          open -= 1;
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{}");
        }, 20);
        return undefined;
      },
    });
    await Promise.all(Array.from({ length: 12 }, () => client.read("device", IDS, bounds())));
    expect(most).toBe(4);
  });

  test("a refused dial names the address", async () => {
    const error = await failure(clientAt(REFUSED_LOOPBACK_PORT).read("device", IDS, bounds()));
    expect(error.kind).toBe("connection");
    expect(error.message).toContain("Check Host, Port");
  });

  test("the page limit is the server's", () => {
    expect(SERVER_PAGE_LIMIT).toBe(1_000);
  });
});
