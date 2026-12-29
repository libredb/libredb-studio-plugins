/**
 * TLS against a real socket, in a workspace's place on this machine: the certificate is checked against the
 * workspace's name with the authorities the runtime trusts, there is no setting that leaves the check out, and a token
 * never reaches a server that did not pass it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { HOST, TOKEN_FIELDS } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeDatabricks, fakeDatabricks } from "../helpers/fake-databricks";
import { refusal } from "../helpers/statements";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial(HOST);
const LOCAL = makeTlsMaterial("localhost");
const servers: FakeDatabricks[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function read(tls: { readonly cert: string; readonly key: string } | undefined, ca?: string) {
  const server = await fakeDatabricks(tls === undefined ? {} : { tls });
  servers.push(server);
  const options = readConnectionOptions({ connection: TOKEN_FIELDS });
  expect(options.tls).toEqual({ rejectUnauthorized: true, identity: HOST });
  const client = createClient({
    options: {
      ...options,
      // The workspace's name, at the port this server was given; the lookup answers this machine for it.
      origin: { ...options.origin, port: server.port },
      ...(ca === undefined ? {} : { tls: { rejectUnauthorized: true, identity: HOST, ca: Buffer.from(ca) } }),
    },
    readOnly: false,
    egress: loopbackEgress(),
  });
  try {
    const bounds = { signal: new AbortController().signal, deadline: Date.now() + 5_000 };
    return { server, answer: client.send({ operation: "catalogs" }, bounds) };
  } finally {
    setTimeout(() => client.close(), 4_000).unref();
  }
}

describe("a workspace's certificate", () => {
  test("of a trusted authority and the workspace's name is taken", async () => {
    const { answer } = await read(MATERIAL.server, MATERIAL.ca);
    expect((await answer).body).toEqual({ catalogs: [] });
  });

  test.each([
    ["of an authority nobody trusts", MATERIAL.server, undefined],
    ["of another authority", MATERIAL.server, MATERIAL.otherCa],
    ["for another name", LOCAL.server, LOCAL.ca],
  ])("%s ends the read, and no request arrives", async (_what, tls, ca) => {
    const { server, answer } = await read(tls, ca);
    const { kind, message, facts } = await refusal(answer);
    expect(kind).toBe("connection");
    expect(message).toContain("The certificate must name the host");
    // Checked before a request is written, so no statement can be running.
    expect(facts.unsettled).toBe(false);
    expect(server.requests).toEqual([]);
  });

  test("is asked for: a server without TLS is never read in the clear", async () => {
    const { server, answer } = await read(undefined);
    const { kind, facts } = await refusal(answer);
    expect(kind).toBe("connection");
    // A TLS failure that is none of the certificate can come behind a request as well.
    expect(facts.unsettled).toBe(true);
    expect(server.requests).toEqual([]);
  });
});
