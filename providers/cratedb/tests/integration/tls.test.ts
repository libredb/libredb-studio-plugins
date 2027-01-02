/**
 * TLS against a real socket: a certificate that is not trusted ends the open, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { PASSWORD } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeServer, fakeServer, table } from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, served } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function open(server: FakeServer, tls: TlsSettings, host = "localhost", more: Opening = {}): Promise<unknown> {
  servers.push(server);
  const ctx = openContext(server.port, {
    ...more,
    tls,
    egress: loopbackEgress(),
    connection: { host, ...more.connection },
  });
  const record = served();
  const { handle } = await record.open(ctx);
  const answer = await record.health?.(handle, callContext());
  await record.close(handle, callContext());
  return answer;
}

const overTls = () => fakeServer({ "SELECT 1 AS one": table(["one integer"], [[1]]) }, MATERIAL.server);
const refused = async (server: FakeServer, tls: TlsSettings, host?: string): Promise<string> => {
  const { kind, message } = await refusalOf(open(server, tls, host));
  expect(kind).toBe("connection");
  expect(message).not.toContain(PASSWORD);
  return message;
};

describe("a server with TLS", () => {
  test("is opened when its authority is given", async () => {
    for (const mode of ["verify-ca", "verify-full"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its mode.
      expect(await open(await overTls(), { mode, caCert: MATERIAL.ca })).toMatchObject({
        description: "CrateDB 6.5.4",
      });
    }
  });

  test("is opened without a check under require", async () => {
    expect(await open(await overTls(), { mode: "require" })).toBeDefined();
  });

  test("is opened through a tunnel by the name of its far end", async () => {
    const tls = { mode: "verify-full", caCert: MATERIAL.ca } as const;
    const server = await overTls();
    await open(server, tls, "127.0.0.1", { tunnelFarEnd: { host: "localhost", port: 4_200 } });
    expect(server.requests[0]?.headers.host).toBe("localhost:4200");
    const other = { tunnelFarEnd: { host: "other.test", port: 4_200 } };
    const { message } = await refusalOf(open(await overTls(), tls, "127.0.0.1", other));
    expect(message).toContain("the certificate names the host");
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }],
  ] as const)("ends the open for %s, and no request arrives", async (_what, tls) => {
    const server = await overTls();
    expect(await refused(server, tls)).toContain("under SSL / TLS");
    expect(server.requests).toEqual([]);
  });

  test("ends the open when the certificate names another host", async () => {
    const server = await overTls();
    expect(await refused(server, { mode: "verify-full", caCert: MATERIAL.ca }, "crate.example")).toContain(
      "the certificate names the host",
    );
    expect(server.requests).toEqual([]);
  });
});

test("neither side falls back: TLS on a plain port and a plain request on one with TLS end the open", async () => {
  const [plain, secure] = [await fakeServer(), await overTls()];
  await refused(plain, { mode: "require" });
  expect(plain.requests).toEqual([]);
  servers.push(secure);
  const { kind } = await refusalOf(served().open(openContext(secure.port)));
  expect(kind).toBe("connection");
  expect(secure.requests).toEqual([]);
});
