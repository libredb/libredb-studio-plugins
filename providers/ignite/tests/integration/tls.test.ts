/**
 * TLS against a real socket: a certificate that is not trusted ends the open before the password is sent, nothing falls
 * back to plain text, and the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { hastened } from "../helpers/clock";
import { loopbackEgress } from "../helpers/egress";
import { type FakeIgnite, type FakeOptions, fakeIgnite } from "../helpers/fake-ignite";
import { openContext, refusalOf, served } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const provider = served();
const servers: FakeIgnite[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function open(options: FakeOptions, tls: TlsSettings, host = "localhost") {
  const server = await fakeIgnite(options);
  servers.push(server);
  const opening = { connection: { host, allowInsecureAuth: true }, tls, egress: loopbackEgress() };
  return { server, answer: provider.open(openContext(server.port, opening)) };
}

describe("a node with TLS", () => {
  test.each<TlsSettings>([
    { mode: "verify-ca", caCert: MATERIAL.ca },
    { mode: "verify-full", caCert: MATERIAL.ca },
    { mode: "require" },
  ])("is signed in to under %p", async (tls) => {
    const { server, answer } = await open({ tls: MATERIAL.server }, tls);
    await answer;
    expect(server.greetings).toHaveLength(1);
  });

  test.each<readonly [string, TlsSettings, string]>([
    ["an authority the machine does not know", { mode: "verify-system" }, "localhost"],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }, "localhost"],
    ["another host's name", { mode: "verify-full", caCert: MATERIAL.ca }, "db.example"],
  ])("ends the open for %s, and no sign-in arrives", async (_, tls, host) => {
    const { server, answer } = await open({ tls: MATERIAL.server }, tls, host);
    const { kind, message } = await refusalOf(answer);
    expect(kind).toBe("connection");
    expect(message).toContain("a certificate Studio does not trust for this host");
    expect(server.greetings).toEqual([]);
  });

  test("that asks for a client's certificate and gets none says so", async () => {
    const asking = { tls: { ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true } };
    const { server, answer } = await open(asking, { mode: "verify-full", caCert: MATERIAL.ca });
    const { kind, message } = await refusalOf(answer);
    expect(kind).toBe("connection");
    expect(message).toMatch(/client certificate/);
    expect(server.greetings).toEqual([]);
  });
});

test("a node without TLS is never signed in to in the clear after TLS failed", async () => {
  await hastened(8_000, async () => {
    const { server, answer } = await open({}, { mode: "require" });
    expect((await refusalOf(answer)).message).toMatch(/^The server did not answer in TLS\..*client certificate/);
    expect(server.asked).toEqual([]);
    expect(server.connections()).toBe(1);
  });
});
