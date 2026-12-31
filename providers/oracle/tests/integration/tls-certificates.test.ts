/**
 * The certificates of a TCPS connection: what the SSL / TLS settings hold reaches the TLS handshake of node-oracledb's
 * Thin driver. The CA alone checks the server, in place of the runtime's own authorities, and a client certificate is
 * shown with its key. The driver hands its one PEM text to TLS as the certificate, the key and the CA alike, under which
 * neither held, so the package's patch of it reads the text by what each part is for (`walletOptions` in
 * `patches/oracledb@26.2.0.patch`), and the package writes that text from what each field is for (`walletContent` in
 * `src/connection.ts`), whatever else was pasted with it.
 *
 * Nothing is mocked: the package's session opens the installed, patched `oracledb` against a TLS server on 127.0.0.1.
 * That server is no Oracle, so every open fails; it notes who spoke to it and hangs up. A client that refuses the
 * server's certificate ends the connection before it speaks, though the server may have seen its handshake through, so
 * a case counts the connections on which the TNS CONNECT packet arrived.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createPrivateKey, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer, getCACertificates, type Server, setDefaultCACertificates } from "node:tls";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { DatabaseConfigError } from "../../src/errors";
import { OracleSession } from "../../src/session";
import { ORACLE_TEST_GRAMMAR } from "../helpers/grammar";
import { openContext } from "../helpers/open-context";
import { CLIENT_NAME, makeTlsMaterial, type TlsMaterial } from "../helpers/tls-material";

/** The TNS packet type of a CONNECT, the first packet a client sends. */
const TNS_CONNECT = 1;

let made: TlsMaterial;
let server: Server;
/** Of each client that sent its CONNECT: the name of the certificate it showed, or null where it showed none. */
const spoke: (string | null)[] = [];

beforeAll(async () => {
  made = makeTlsMaterial();
  // The client's certificate is asked for and never required, so a client that shows none is seen.
  server = createServer(
    { ...made.server, ca: made.ca.cert, requestCert: true, rejectUnauthorized: false },
    (socket) => {
      socket.on("error", () => {});
      socket.once("data", (packet: Buffer) => {
        if (packet[4] === TNS_CONNECT) {
          const { subject } = socket.getPeerCertificate();
          spoke.push(socket.authorized ? String(subject.CN) : null);
        }
        socket.destroy();
      });
    },
  );
  // A client that refuses the server's certificate says so with an alert.
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  spoke.length = 0;
});

/** Runs `work` in a process whose own authorities include the one that signed the server's certificate. */
async function trustingTheCa(work: () => Promise<unknown>): Promise<void> {
  const own = getCACertificates("default");
  setDefaultCACertificates([...own, made.ca.cert]);
  try {
    await work();
  } finally {
    setDefaultCACertificates(own);
  }
}

/** Opens a connection to `host` with `tls`, and answers why it failed. */
async function failedOpen(host: string, tls: TlsSettings): Promise<Error> {
  const { port } = server.address() as AddressInfo;
  const connection = { host, port, user: "reader", password: randomUUID(), serviceName: "FREEPDB1" };
  const session = new OracleSession(openContext(connection, { tls }), ORACLE_TEST_GRAMMAR);
  try {
    await session.connect();
  } catch (error) {
    return error as Error;
  } finally {
    await session.disconnect();
  }
  throw new Error("expected the open to fail: the server hangs up on every client");
}

describe("the certificates of a TCPS connection", () => {
  test.each(["require", "verify-ca", "verify-full"] as const)(
    "%s with a CA alone checks the server by it and shows no certificate",
    async (mode) => {
      await failedOpen("localhost", { mode, caCert: made.ca.cert });
      expect(spoke).toEqual([null]);
    },
  );

  test("a client certificate and its key beside the CA are shown to the server", async () => {
    const { cert: clientCert, key: clientKey } = made.client;
    await failedOpen("localhost", { mode: "verify-full", caCert: made.ca.cert, clientCert, clientKey });
    expect(spoke).toEqual([CLIENT_NAME]);
  });

  test("a server that the CA did not sign is refused, with a client certificate as without", async () => {
    const { cert: clientCert, key: clientKey } = made.client;
    for (const client of [{}, { clientCert, clientKey }]) {
      // oxlint-disable-next-line no-await-in-loop -- one open after the other, so the server's notes are of one alone.
      const { message } = await failedOpen("localhost", { mode: "verify-ca", caCert: made.otherCa.cert, ...client });
      expect(message).toContain("NJS-506");
    }
    expect(spoke).toEqual([]);
  });

  test("verify-full refuses a server of another name, which verify-ca does not look at", async () => {
    const { message } = await failedOpen("127.0.0.1", { mode: "verify-full", caCert: made.ca.cert });
    expect(message).toContain("NJS-508");
    expect(spoke).toEqual([]);
    await failedOpen("127.0.0.1", { mode: "verify-ca", caCert: made.ca.cert });
    expect(spoke).toEqual([null]);
  });

  test("without a CA the runtime's own authorities check the server, with a client certificate as without", async () => {
    const { cert: clientCert, key: clientKey } = made.client;
    // One file with the certificate and the key in it, pasted into both fields, is read as the two are.
    const both = clientCert + clientKey;
    await failedOpen("localhost", { mode: "verify-system", clientCert, clientKey });
    expect(spoke).toEqual([]);
    await trustingTheCa(async () => {
      await failedOpen("localhost", { mode: "verify-system" });
      await failedOpen("localhost", { mode: "verify-system", clientCert, clientKey });
      await failedOpen("localhost", { mode: "verify-system", clientCert: both, clientKey: both });
    });
    expect(spoke).toEqual([null, CLIENT_NAME, CLIENT_NAME]);
  });

  test("a CA pasted with its private key is the one authority all the same", async () => {
    const { ca, otherCa } = made;
    await failedOpen("localhost", { mode: "verify-ca", caCert: ca.cert + ca.key });
    await failedOpen("localhost", { mode: "verify-ca", caCert: otherCa.cert + otherCa.key + ca.cert });
    expect(spoke).toEqual([null, null]);
    await trustingTheCa(async () => {
      const { message } = await failedOpen("localhost", { mode: "verify-ca", caCert: otherCa.cert + otherCa.key });
      expect(message).toContain("NJS-506");
    });
    expect(spoke).toEqual([null, null]);
  });

  test("a chain pasted with the client's key checks no server", async () => {
    const { ca, client, otherCa } = made;
    const { message } = await failedOpen("localhost", {
      mode: "verify-ca",
      caCert: otherCa.cert,
      clientCert: client.cert + ca.cert,
      clientKey: client.key + client.cert + ca.cert,
    });
    expect(message).toContain("NJS-506");
    expect(spoke).toEqual([]);
  });

  test("a field that does not hold what it is for is refused by name before any socket opens", async () => {
    const { ca, client, server: other } = made;
    const encrypted = createPrivateKey(client.key).export({
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase: randomUUID(),
    }) as string;
    const pair = "Invalid ssl.clientCert and ssl.clientKey: give both or neither";
    const key = "Invalid ssl.clientKey: expected a PEM private key without a passphrase";
    const ofAnother = "Invalid ssl.clientKey: not the key of the first certificate in ssl.clientCert";
    const cases: readonly (readonly [Omit<TlsSettings, "mode">, string])[] = [
      [{ clientCert: client.cert }, pair],
      [{ clientKey: client.key }, pair],
      [{ clientCert: client.cert, clientKey: "" }, pair],
      ...["a key", " \n", client.cert, client.key.slice(0, -3), encrypted].map(
        (clientKey) => [{ clientCert: client.cert, clientKey }, key] as const,
      ),
      [{ clientCert: client.cert, clientKey: other.key }, ofAnother],
      [{ clientCert: ca.cert + client.cert, clientKey: client.key }, ofAnother],
      ...["a certificate", " \n", client.key, client.cert.slice(0, -3)].map(
        (clientCert) =>
          [{ clientCert, clientKey: client.key }, "Invalid ssl.clientCert: expected PEM certificates"] as const,
      ),
      ...[
        "an authority",
        " \n",
        ca.key,
        ca.cert.slice(0, 200) + ca.key,
        ca.cert.replace(/-----END.*/, "") + ca.cert,
        ca.cert + ca.cert.slice(0, 200),
      ].map((caCert) => [{ caCert }, "Invalid ssl.caCert: expected PEM certificates"] as const),
    ];
    let dialled = 0;
    const count = (): void => void (dialled += 1);
    server.on("connection", count);
    for (const [fields, words] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one open after the other, so each refusal is its own.
      const refusal = await failedOpen("localhost", { mode: "verify-full", caCert: ca.cert, ...fields });
      expect(refusal).toBeInstanceOf(DatabaseConfigError);
      expect(refusal.message).toBe(words);
    }
    server.off("connection", count);
    expect(dialled).toBe(0);
  });
});
