/**
 * TLS against a real socket: a certificate that is not trusted ends the read, nothing falls back to plain HTTP, and
 * the failure says what to change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { AzureRequest } from "../../src/requests";
import { KEY_FIELDS, SAS, TOKEN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeAzure, fakeAzure } from "../helpers/fake-azure";
import { bounds, refusalOfWork } from "../helpers/served-client";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const TABLES: AzureRequest = { row: "tables", count: 1 };
const PEEK: AzureRequest = { row: "peek", queue: "jobs", count: 1 };
const ANSWERS = { tables: { body: { value: [] } }, peek: { body: "<QueueMessagesList/>" } };
const servers: FakeAzure[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function read(
  server: FakeAzure,
  tls: TlsSettings,
  { request = TABLES, ...fields }: { readonly request?: AzureRequest; readonly [field: string]: unknown } = {},
): Promise<string> {
  servers.push(server);
  const connection = { host: "localhost", port: server.port, ...KEY_FIELDS, allowInsecureAuth: true, ...fields };
  const client = createClient(readConnectionOptions({ connection: connection as never, tls }), loopbackEgress());
  try {
    const { text, bytes } = await client.send(request, bounds());
    return `${text}${bytes.toString("utf8")}`;
  } finally {
    client.close();
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const { kind, message } = await refusalOfWork(work);
  expect(kind).toBe("connection");
  return message;
}

const overTls = () => fakeAzure(ANSWERS, { tls: MATERIAL.server });
const TRUSTED = { mode: "verify-full", caCert: MATERIAL.ca } as const;

describe("a server with TLS", () => {
  test("is read on each of its ports when its authority is given", async () => {
    const server = await overTls();
    for (const mode of ["verify-ca", "verify-full"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time, so a failure names its mode.
      expect(await read(server, { mode, caCert: MATERIAL.ca })).toBe('{"value":[]}');
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await read(server, { mode, caCert: MATERIAL.ca }, { request: PEEK })).toBe("<QueueMessagesList/>");
    }
  });

  test("is read without a check under require", async () => {
    expect(await read(await overTls(), { mode: "require" })).toBe('{"value":[]}');
  });

  test.each([
    ["an authority the machine does not know", { mode: "verify-system" }],
    ["another authority", { mode: "verify-full", caCert: MATERIAL.otherCa }],
  ] as const)("ends the read for %s, and no request arrives", async (_what, tls) => {
    const server = await overTls();
    expect(await refusal(read(server, tls))).toContain("under SSL / TLS");
    expect(await refusal(read(server, tls, { request: PEEK, authMethod: "sas", password: SAS }))).not.toContain("sig=");
    expect(server.requests).toEqual([]);
  });

  test("ends the read when the certificate names another host, and when it has ended", async () => {
    const server = await overTls();
    expect(await refusal(read(server, TRUSTED, { host: "logs.example" }))).toContain(
      "that the certificate names logs.example",
    );
    const expired = await fakeAzure(ANSWERS, { tls: MATERIAL.expired });
    expect(await refusal(read(expired, TRUSTED))).toContain("CERT_HAS_EXPIRED");
    expect([...server.requests, ...expired.requests]).toEqual([]);
  });

  test("that asks for a client certificate is read with one, and not without", async () => {
    const asking = { ...MATERIAL.server, ca: MATERIAL.ca, requestCert: true, rejectUnauthorized: true };
    const server = await fakeAzure(ANSWERS, { tls: asking });
    await refusal(read(server, TRUSTED));
    expect(server.requests).toEqual([]);
    const { cert, key } = MATERIAL.client;
    expect(await read(server, { ...TRUSTED, clientCert: cert, clientKey: key })).toBe('{"value":[]}');
  });

  test("takes an access token, which is never sent without TLS", async () => {
    const server = await overTls();
    const token = { authMethod: "token", password: TOKEN };
    await read(server, TRUSTED, token);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    await expect(read(server, { mode: "disable" }, token)).rejects.toThrow("sent over TLS alone");
    expect(server.requests).toHaveLength(1);
  });

  test("answers plain HTTP with a sentence about the address", async () => {
    expect(await refusal(read(await overTls(), { mode: "disable" }))).toContain("choose an SSL mode");
  });
});

test("a server without TLS is never read in the clear after TLS failed", async () => {
  const server = await fakeAzure(ANSWERS);
  const said =
    "The port answers without TLS, or with one that does not fit. For a server without TLS choose SSL mode disable.";
  expect(await refusal(read(server, { mode: "require" }))).toBe(said);
  expect(server.requests).toEqual([]);
});
