/**
 * TLS against a real socket: a certificate that is not trusted ends the open before the password is sent, nothing falls
 * back to plain text, and the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { loopbackEgress } from "../helpers/egress";
import { type FakeTdengine, fakeTdengine } from "../helpers/fake-tdengine";
import { openContext, refusalOf, served } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const provider = served();
const servers: FakeTdengine[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function open(encrypted: boolean, tls: TlsSettings, host = "localhost") {
  const server = await fakeTdengine(encrypted ? { tls: MATERIAL.server } : {});
  servers.push(server);
  const opening = { connection: { host, allowInsecureAuth: true }, tls, egress: loopbackEgress() };
  return { server, answer: provider.open(openContext(server.port, opening)) };
}

describe("a proxy with TLS", () => {
  test.each<TlsSettings>([
    { mode: "verify-ca", caCert: MATERIAL.ca },
    { mode: "verify-full", caCert: MATERIAL.ca },
    { mode: "require" },
  ])("is signed in to under %p", async (tls) => {
    const { server, answer } = await open(true, tls);
    await answer;
    expect(server.sessions).toHaveLength(1);
  });

  test.each<readonly [string, TlsSettings, string]>([
    ["an authority the machine does not know", { mode: "verify-system" }, "localhost"],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }, "localhost"],
    ["another host's name", { mode: "verify-full", caCert: MATERIAL.ca }, "db.example"],
  ])("ends the open for %s, and no sign-in arrives", async (_, tls, host) => {
    const { server, answer } = await open(true, tls, host);
    const { kind, message } = await refusalOf(answer);
    expect(kind).toBe("connection");
    expect(message).toContain("a certificate Studio does not trust for this host");
    expect(server.sessions).toEqual([]);
  });
});

test("a server without TLS is never signed in to in the clear after TLS failed", async () => {
  const { server, answer } = await open(false, { mode: "require" });
  expect((await refusalOf(answer)).message).toStartWith("The server did not answer the TLS greeting.");
  expect(server.sessions).toEqual([]);
}, 15_000);
