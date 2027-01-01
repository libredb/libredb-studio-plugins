/**
 * TLS against a real socket, for the catalog and for the server of its tokens: a certificate that is not trusted ends
 * the open before a request, nothing falls back to plain HTTP, and the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { type Catalog, catalogServer } from "../helpers/catalog-server";
import { CLIENT_SECRET, TOKEN, WITH_OAUTH, WITH_TOKEN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { callContext, openContext, refusalOf, served } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const TRUSTED = { mode: "verify-full", caCert: MATERIAL.ca } as const;
const servers: Catalog[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serving(tls?: Parameters<typeof catalogServer>[0]): Promise<Catalog> {
  const server = await catalogServer(tls);
  servers.push(server);
  return server;
}

async function open(server: Catalog, tls: TlsSettings | undefined, connection: object = {}): Promise<string> {
  const provider = served();
  const given = { host: "localhost", ...WITH_TOKEN, ...connection };
  const context = openContext(server.port, {
    ...(tls === undefined ? {} : { tls }),
    connection: given,
    egress: loopbackEgress(),
  });
  const { handle } = await provider.open(context);
  await provider.close(handle, callContext());
  return "opened";
}

const LOOK = "Check Port, and the mode and the certificates under SSL / TLS.";

describe("a catalog with TLS", () => {
  test("is read when its authority is given, and without a check under require", async () => {
    for (const tls of [TRUSTED, { ...TRUSTED, mode: "verify-ca" }, { mode: "require" }] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await open(await serving(MATERIAL.server), tls)).toBe("opened");
    }
  });

  test.each([
    ["a certificate that is out of date", TRUSTED, "localhost", "expired"],
    ["an authority the machine does not know", { mode: "verify-system" }, "localhost", "server"],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }, "localhost", "server"],
    ["a certificate of another host", TRUSTED, "catalog.example", "server"],
  ] as const)("ends the open for %s, and no request arrives", async (_, tls, host, presented) => {
    const server = await serving(MATERIAL[presented]);
    const { kind, message } = await refusalOf(open(server, tls, { host }));
    expect([kind, message]).toEqual([
      "connection",
      expect.stringContaining("The server's certificate could not be verified"),
    ]);
    expect(message).toEndWith(LOOK);
    expect(server.requests).toEqual([]);
  });

  test("that asks for a client certificate is told so, and takes one", async () => {
    const server = await serving({ ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true });
    expect(await refusalOf(open(server, TRUSTED))).toEqual({
      kind: "authentication",
      message: `The server asks for a client certificate. ${LOOK}`,
    });
    expect(server.requests).toEqual([]);
    const { cert, key } = MATERIAL.client;
    expect(await open(server, { ...TRUSTED, clientCert: cert, clientKey: key })).toBe("opened");
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await serving();
  const { message } = await refusalOf(open(server, { mode: "require" }));
  expect(message).toBe(`The server does not speak TLS on this port. ${LOOK}`);
  expect(server.requests).toEqual([]);
});

test("a server with TLS that is asked in the clear gets no request", async () => {
  const server = await serving(MATERIAL.server);
  expect(await refusalOf(open(server, undefined, { allowInsecureAuth: true }))).toEqual({
    kind: "connection",
    message: expect.stringMatching(
      /Check Host, Port and the network path, and choose an SSL mode if the server speaks TLS\.$/,
    ) as string,
  });
  expect(JSON.stringify(server.requests)).not.toContain(TOKEN);
});

describe("the server of the tokens", () => {
  test("is trusted by this machine's authorities alone, and gets no secret else", async () => {
    const [catalog, login] = [await serving(MATERIAL.server), await serving(MATERIAL.server)];
    const connection = { ...WITH_OAUTH, tokenUrl: `https://localhost:${login.port}/token` };
    const { kind, message } = await refusalOf(open(catalog, TRUSTED, connection));
    expect(kind).toBe("connection");
    expect(message).toStartWith("No token was given. The server's certificate could not be verified");
    expect(message).toEndWith(
      "Check Token URL. Its certificate has to come from an authority this machine trusts, and Studio has no certificate of its own for it.",
    );
    expect([catalog.requests, login.requests]).toEqual([[], []]);
  });

  test("is dialled as the catalog is where it is the same server", async () => {
    const catalog = await serving(MATERIAL.server);
    expect(await open(catalog, TRUSTED, WITH_OAUTH)).toBe("opened");
    const tokenUrl = `https://localhost:${catalog.port}/v1/oauth/tokens`;
    expect(await open(catalog, TRUSTED, { ...WITH_OAUTH, tokenUrl })).toBe("opened");
    const [token, config] = catalog.requests;
    expect(token?.text).toContain(CLIENT_SECRET);
    expect(config?.headers.authorization).toBe(`Bearer ${catalog.tokens[0]}`);
  });
});
