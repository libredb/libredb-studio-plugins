/**
 * TLS against a real socket, in an org's place on this machine: the certificate is checked against the My Domain with
 * the authorities the runtime trusts, there is no setting that leaves the check out, and neither the secret nor a token
 * reaches a server that did not pass it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { bounds, failureOf } from "../helpers/client";
import { FIELDS, HOST } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeSalesforce, fakeSalesforce } from "../helpers/fake-salesforce";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial(HOST);
const LOCAL = makeTlsMaterial("localhost");
const open: { close(): unknown }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((each) => each.close()));
});

async function read(
  tls: { readonly cert: string; readonly key: string } | undefined,
  ca?: string,
): Promise<{ server: FakeSalesforce; answer: Promise<unknown> }> {
  const server = await fakeSalesforce(tls === undefined ? {} : { tls });
  const options = readConnectionOptions(FIELDS);
  expect(options.tls).toEqual({ rejectUnauthorized: true, identity: HOST });
  const client = createClient({
    options: {
      ...options,
      // The My Domain, at the port this server was given; the lookup answers this machine for it.
      origin: { ...options.origin, port: server.port },
      ...(ca === undefined ? {} : { tls: { rejectUnauthorized: true, identity: HOST, ca: Buffer.from(ca) } }),
    },
    egress: loopbackEgress(),
  });
  open.push(client, server);
  const answer = client.send({ operation: "root" }, bounds({ deadline: Date.now() + 5_000 }));
  answer.catch(() => undefined);
  return { server, answer };
}

describe("an org's certificate", () => {
  test("of a trusted authority and the My Domain is taken", async () => {
    const { server, answer } = await read(MATERIAL.server, MATERIAL.ca);
    await answer;
    expect(server.asked()).toEqual(["token", "root"]);
  });

  test.each([
    ["of an authority nobody trusts", MATERIAL.server, undefined],
    ["of another authority", MATERIAL.server, MATERIAL.otherCa],
    ["for another name", LOCAL.server, LOCAL.ca],
  ])("%s ends the sign-in, and no request arrives", async (_what, tls, ca) => {
    const { server, answer } = await read(tls, ca);
    const { kind, message } = await failureOf(answer);
    expect(kind).toBe("connection");
    expect(message).toContain("The certificate must name the My Domain");
    expect(server.requests).toEqual([]);
  });

  test("is asked for: a server without TLS is never read in the clear", async () => {
    const { server, answer } = await read(undefined);
    expect((await failureOf(answer)).kind).toBe("connection");
    expect(server.requests).toEqual([]);
  });
});
