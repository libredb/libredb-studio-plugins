/**
 * The built bundle under Node.js: the entry loads no driver, the first open does, a read answers exact numbers, and a
 * certificate is checked against the host that was typed, a name or an address.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ServerCredentials } from "@grpc/grpc-js";
import { elems, jsonIetf, startTarget, stopTargets } from "../helpers/fake-target";
import { builtForNode, type NodeChild } from "../helpers/node-child";
import { makeTlsMaterial } from "../helpers/tls-material";

const BOUND_MS = 120_000;
let child: NodeChild;
beforeAll(async () => {
  child = await builtForNode();
}, BOUND_MS);
afterAll(() => {
  child.remove();
  stopTargets();
});

test(
  "the bundle opens a target and reads it",
  async () => {
    const { port, received } = await startTarget({
      get: () => [
        {
          update: [
            {
              path: elems("interfaces", ["interface", { name: "Ethernet1/0" }]),
              val: jsonIetf('{"in-octets":18446744073709551615,"rate":1.10,"auth-password":"leak"}'),
            },
          ],
        },
      ],
    });
    const answer = await child.run(
      `const before = wireLoaded();
       const { handle, serverVersion } = await open();
       const after = wireLoaded();
       const read = await run(handle, { get: "/interfaces/interface[name=*]" });
       await record.impl.close(handle, context());
       print({ bun: process.versions.bun ?? null, before, after, serverVersion, ...read });`,
      port,
    );
    expect(answer).toMatchObject({
      bun: null,
      before: false,
      after: true,
      serverVersion: "0.10.0",
      rows: [{ name: "Ethernet1/0", "in-octets": "18446744073709551615", rate: "1.10" }],
      warnings: [expect.stringContaining("1 value was withheld")],
    });
    expect(received.map(({ call }) => call)).toEqual(["Capabilities", "Subscribe", "Get"]);
  },
  BOUND_MS,
);

test(
  "the bundle checks a certificate against the name or the address of the host",
  async () => {
    const material = makeTlsMaterial();
    try {
      const outcomes = async (server: string) => {
        const pair = {
          private_key: Buffer.from(material.pem(`${server}.key`)),
          cert_chain: Buffer.from(material.pem(`${server}.crt`)),
        };
        const { port } = await startTarget({ credentials: ServerCredentials.createSsl(null, [pair]) });
        return child.run(
          `const answers = {};
           for (const host of ["gnmi.test", "127.0.0.1", "elsewhere.test"]) {
             answers[host] = await open(host, { mode: "verify-full", caCert: input.caCert }).then(
               async ({ handle }) => { await record.impl.close(handle, context()); return "opened"; },
               (error) => error.message,
             );
           }
           print(answers);`,
          port,
          { caCert: material.pem("ca.crt") },
        );
      };
      const refused = expect.stringContaining("is for another name");
      expect(await outcomes("server")).toEqual({
        "gnmi.test": "opened",
        "127.0.0.1": "opened",
        "elsewhere.test": refused,
      });
      expect(await outcomes("elsewhere")).toEqual({
        "gnmi.test": refused,
        "127.0.0.1": refused,
        "elsewhere.test": "opened",
      });
    } finally {
      material.remove();
    }
  },
  BOUND_MS,
);
