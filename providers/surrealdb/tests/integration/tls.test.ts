/** TLS as a connection meets it: a server's certificate checked, not trusted, for another name, and no TLS at all. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ServerCredentials } from "@grpc/grpc-js";
import { loopbackEgress } from "../helpers/egress";
import { int, startServer, stopServers, whole } from "../helpers/fake-server";
import { callContext, connectionTo, impl, openContext, refusalOf, rejection } from "../helpers/served";
import { makeTlsMaterial, type TlsMaterial } from "../helpers/tls-material";

let material: TlsMaterial;
const ports: Record<string, number> = {};

beforeAll(async () => {
  material = makeTlsMaterial();
  const certificate = (name: string, client: boolean) =>
    ServerCredentials.createSsl(
      Buffer.from(material.pem("ca.crt")),
      [{ cert_chain: Buffer.from(material.pem(`${name}.crt`)), private_key: Buffer.from(material.pem(`${name}.key`)) }],
      client,
    );
  const query = () => whole(int(1));
  ports.server = (await startServer({ query, credentials: certificate("server", false) })).port;
  ports.elsewhere = (await startServer({ query, credentials: certificate("elsewhere", false) })).port;
  ports.mutual = (await startServer({ query, credentials: certificate("server", true) })).port;
  ports.plain = (await startServer({ query })).port;
});

afterAll(() => {
  stopServers();
  material.remove();
});

const open = async (server: string, tls: object | undefined, host = "surrealdb.test") => {
  const context = openContext(connectionTo(ports[server] as number, { host }), {
    socketEgress: loopbackEgress(),
    deadline: Date.now() + 5_000,
    ...(tls === undefined ? {} : { tls: tls as never }),
  });
  const { handle, serverVersion } = await impl.open(context);
  await impl.close(handle, callContext());
  return serverVersion;
};
const ca = () => ({ caCert: material.pem("ca.crt") });

test("a certificate is checked against the CA that is given and the host", async () => {
  expect(await open("server", { mode: "verify-full", ...ca() })).toBe("4.1.5");
  expect(await open("server", { mode: "verify-ca", ...ca() })).toBe("4.1.5");
  expect(await open("elsewhere", { mode: "require" })).toBe("4.1.5");
});

test("a client's certificate is sent where one is given", async () => {
  const client = { clientCert: material.pem("client.crt"), clientKey: material.pem("client.key") };
  expect(await open("mutual", { mode: "verify-full", ...ca(), ...client })).toBe("4.1.5");
});

describe("a handshake that fails says what is wrong, and that nothing was sent", () => {
  test.each<[string, string, () => object | undefined, string]>([
    [
      "another CA",
      "server",
      () => ({ mode: "verify-full", caCert: material.pem("other-ca.crt") }),
      "Paste the CA that signed it",
    ],
    ["a CA nobody gave", "server", () => ({ mode: "verify-full" }), "Paste the CA that signed it"],
    ["another name", "elsewhere", () => ({ mode: "verify-full", ...ca() }), "is for another name"],
    [
      "another name with the mode verify-ca",
      "elsewhere",
      () => ({ mode: "verify-ca", ...ca() }),
      "is for another name",
    ],
    ["TLS to a server without it", "plain", () => ({ mode: "verify-full", ...ca() }), "answered without TLS"],
  ])("%s", async (_, server, tls, words) => {
    const { kind, message } = refusalOf(await rejection(open(server, tls())));
    expect(kind).toBe("connection");
    expect(message).toContain(words);
    expect(message).toEndWith("Nothing was sent.");
  });
});

test("a password does not leave for a far host without TLS", async () => {
  const { message } = refusalOf(await rejection(open("plain", undefined)));
  expect(message).toContain("Nothing was sent.");
  expect(message).toContain("TLS");
});
