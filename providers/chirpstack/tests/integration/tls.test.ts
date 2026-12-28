/** TLS end to end: what each SSL mode accepts, and that no key is sent where the certificate or the transport is wrong. */
import { describe, expect, test } from "bun:test";
import { ServerCredentials } from "@grpc/grpc-js";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { capturedAnswers } from "../helpers/captured";
import { startFakeServer } from "../helpers/fake-server";
import { openServed, refusalOf } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";

const material = makeTlsMaterial();

async function withServer<Answer>(
  tls: boolean,
  work: (server: Awaited<ReturnType<typeof startFakeServer>>) => Promise<Answer>,
) {
  const pair = { private_key: Buffer.from(material.key), cert_chain: Buffer.from(material.cert) };
  const credentials = tls ? ServerCredentials.createSsl(null, [pair]) : ServerCredentials.createInsecure();
  const server = await startFakeServer(capturedAnswers(), credentials);
  try {
    return await work(server);
  } finally {
    server.stop();
  }
}
const over = (tls: TlsSettings, host = "localhost") => ({ connection: { host }, tls });

describe("TLS", () => {
  test("verify-full and verify-ca read a server whose certificate the given CA signed", async () => {
    for (const mode of ["verify-full", "verify-ca"] as const)
      await withServer(true, async (server) => {
        const session = await openServed(server, over({ mode, caCert: material.ca }));
        expect((await session.run({ read: "gateways" })).rows).toHaveLength(2);
        await session.close();
      });
  });

  test("a certificate of another CA is refused, and the key is not sent", async () => {
    await withServer(true, async (server) => {
      const refusal = await refusalOf(openServed(server, over({ mode: "verify-full", caCert: material.otherCa })));
      expect(refusal.kind).toBe("connection");
      expect(refusal.message).toMatch(/certificate/i);
      expect(server.received).toEqual([]);
    });
  });

  test("verify-full refuses a certificate made for another name, and require accepts it", async () => {
    await withServer(true, async (server) => {
      const refusal = await refusalOf(
        openServed(server, over({ mode: "verify-full", caCert: material.ca }, "127.0.0.1")),
      );
      expect(refusal.kind).toBe("connection");
      expect(server.received).toEqual([]);
      const session = await openServed(server, over({ mode: "require" }, "127.0.0.1"));
      await session.close();
      expect(server.received.length).toBeGreaterThan(0);
    });
  });

  test("an SSL mode against ChirpStack's own port says that a proxy must provide TLS", async () => {
    await withServer(false, async (server) => {
      const { kind, message } = await refusalOf(openServed(server, over({ mode: "require" })));
      expect(kind).toBe("connection");
      expect(message).toContain("needs a TLS proxy in front of it");
      expect(server.received).toEqual([]);
    });
  });

  test("no SSL mode against a TLS port says to choose one", async () => {
    await withServer(true, async (server) => {
      const { kind, message } = await refusalOf(openServed(server, { connection: { host: "localhost" } }));
      expect(kind).toBe("connection");
      expect(message).toContain("choose an SSL mode");
    });
  });
});
