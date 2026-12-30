/**
 * TLS against a real socket under Google's two names, on this machine: a child of Node.js, whose authorities are the
 * ones it trusts and NODE_EXTRA_CA_CERTS, opens the record. No setting leaves the check out, and neither the signed
 * text nor the token reaches a server that did not pass it.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { sheet } from "../helpers/cells";
import { type FakeGoogle, fakeGoogle, spreadsheetOf } from "../helpers/fake-google-sheets";
import { type NodeChild, nodeChild } from "../helpers/node-child";
import { makeTlsMaterial } from "../helpers/tls-material";

const BOUND_MS = 60_000;
const TOKEN = "oauth2.googleapis.com";
const API = "sheets.googleapis.com";
const BOTH = makeTlsMaterial(`${TOKEN},DNS:${API}`);
const TOKEN_ALONE = makeTlsMaterial(TOKEN);
const ELSEWHERE = makeTlsMaterial("localhost");

let child: NodeChild;
let google: FakeGoogle | undefined;
beforeAll(async () => {
  child = await nodeChild();
}, BOUND_MS);
afterAll(() => child.remove());
afterEach(async () => {
  await google?.close();
  google = undefined;
});

async function open(tls: { readonly cert: string; readonly key: string } | undefined, ca: string | undefined) {
  google = await fakeGoogle(spreadsheetOf(sheet(0, "Orders", [])), tls);
  const file = path.join(child.directory, "ca.crt");
  if (ca !== undefined) writeFileSync(file, ca);
  const said = await child.run(
    `
const origin = (host) => ({ scheme: "https", host, port: ${google.port} });
const record = impl({ tokenOrigin: origin("${TOKEN}"), apiOrigin: origin("${API}") });
console.log(JSON.stringify(await said(record.open(opening()))));`,
    ca === undefined ? {} : { NODE_EXTRA_CA_CERTS: file },
  );
  return { said, assertions: google.assertions.length, reads: google.reads.length };
}

test(
  "a certificate of a trusted authority for Google's names is taken",
  async () => {
    expect(await open(BOTH.server, BOTH.ca)).toEqual({ said: "answered", assertions: 1, reads: 1 });
  },
  BOUND_MS,
);

test.each([
  ["of an authority nobody trusts", BOTH.server, undefined, TOKEN, 0],
  ["of another authority", BOTH.server, BOTH.otherCa, TOKEN, 0],
  ["for another name", ELSEWHERE.server, ELSEWHERE.ca, TOKEN, 0],
  ["for the name of the sign-in alone", TOKEN_ALONE.server, TOKEN_ALONE.ca, API, 1],
] as const)(
  "a certificate %s ends the open, and nothing arrives",
  async (_what, tls, ca, host, assertions) => {
    expect(await open(tls, ca)).toEqual({
      said: `The certificate of ${host} was not accepted. It must name the host and be signed by an authority the Studio server trusts.`,
      assertions,
      reads: 0,
    });
  },
  BOUND_MS,
);

test(
  "a server without TLS is never read in the clear",
  async () => {
    expect(await open(undefined, undefined)).toEqual({ said: expect.any(String), assertions: 0, reads: 0 });
  },
  BOUND_MS,
);
