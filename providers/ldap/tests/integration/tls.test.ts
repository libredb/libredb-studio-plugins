/** TLS on real sockets: from the first byte and behind StartTLS, and what is said where it does not come up. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { checkCautions } from "../../src/cautions";
import { EVERY_ENTRY } from "../../src/filter";
import { readRoot } from "../../src/root";
import { readFew } from "../../src/search";
import { resultAnswer, type Script } from "../helpers/ldap-server";
import { clientOf, failure, type LineOptions, scripted, SIGN_IN, timeOf } from "../helpers/line";
import { makeTlsMaterial } from "../helpers/tls-material";

const { ca, expired, otherCa, server: pair } = makeTlsMaterial();
const VERIFIED: TlsSettings = { mode: "verify-full", caCert: ca };
const START = { ...SIGN_IN, tlsStart: "starttls" };

async function opened(script: Script, options: LineOptions) {
  const server = await scripted(script);
  const reader = clientOf(server.port, options).reader(timeOf());
  const search = { base: "", scope: "base", filter: EVERY_ENTRY.bytes, attributes: [] } as const;
  const { kind, message } = await failure(readFew(reader, search));
  return { kind, message: message.replaceAll(String(server.port), "PORT"), server };
}

describe.each([
  ["from the first byte", false],
  ["behind StartTLS", true],
])("TLS %s", (_, starts) => {
  const connection = starts ? START : SIGN_IN;
  const tls = { ...pair, starts };

  // Security: the password is never on the wire before TLS is up.
  test("protects the sign-in and every search", async () => {
    const { kind, server } = await opened({ tls }, { connection, tls: { ...VERIFIED } });
    expect(kind).toBe("none");
    expect(server.names()).toEqual([...(starts ? ["startTls"] : []), "bind", "search"]);
    expect(server.requests.filter(({ name }) => name !== "startTls").every((sent) => sent.isProtected)).toBeTrue();
  });

  test.each([
    ["another authority", { mode: "verify-ca", caCert: otherCa }],
    ["no authority", { mode: "verify-full" }],
  ])("is refused of a certificate of %s, and no password leaves", async (_name, settings) => {
    const { kind, message, server } = await opened({ tls }, { connection, tls: settings });
    expect({ kind, message }).toEqual({
      kind: "connection",
      message:
        "The certificate of 127.0.0.1:PORT could not be verified: check Host, and the CA certificate under SSL / TLS.",
    });
    expect(server.names()).not.toContain("bind");
  });

  test("is refused of a certificate that is out of date, and no password leaves", async () => {
    const { kind, message, server } = await opened(
      { tls: { ...expired, starts } },
      { connection, tls: { ...VERIFIED } },
    );
    expect({ kind, message }).toEqual({
      kind: "connection",
      message: "The certificate of 127.0.0.1:PORT is out of date, or not valid yet.",
    });
    expect(server.names()).not.toContain("bind");
  });

  test("is up without a check where the mode asks for none", async () => {
    const { kind } = await opened({ tls }, { connection, tls: { mode: "require" } });
    expect(kind).toBe("none");
  });

  test("says that the server wants a client certificate", async () => {
    const { kind, message } = await opened({ tls: { ...tls, ca } }, { connection, tls: { ...VERIFIED } });
    expect({ kind, message }).toEqual({
      kind: "authentication",
      message: "The server asks for a client certificate. Give one under SSL / TLS, with its key.",
    });
  });

  // Security: a connection whose server could be another one is told at each test, and so is who the server takes it for.
  test("is told where the certificate is not checked, and what the client's own is known as", async () => {
    const answers: Script["answers"] = ({ id, name }) =>
      name === "whoAmI" ? resultAnswer(id, 0x78, { value: "dn:uid=reader" }) : "usual";
    const server = await scripted({ tls: { ...tls, ca }, answers });
    const told = async (mode: TlsSettings["mode"]) => {
      const reader = clientOf(server.port, {
        connection: { ...(starts ? { tlsStart: "starttls" } : {}), signIn: "certificate" },
        tls: { mode, caCert: ca, clientCert: pair.cert, clientKey: pair.key },
      }).reader(timeOf());
      return checkCautions(reader, await readRoot(reader));
    };
    const known = { id: "known-as", text: "The server knows this certificate as dn:uid=reader." };
    expect(await told("verify-full")).toEqual([known]);
    expect(await told("require")).toEqual([
      known,
      {
        id: "certificate-not-verified",
        text: "The server's certificate is not checked in this SSL mode, so another server could answer in its place.",
      },
    ]);
  });

  test("carries a sign-in by the client's certificate", async () => {
    const { kind, server } = await opened(
      { tls: { ...tls, ca } },
      {
        connection: { ...(starts ? { tlsStart: "starttls" } : {}), signIn: "certificate" },
        tls: { ...VERIFIED, clientCert: pair.cert, clientKey: pair.key },
      },
    );
    expect(kind).toBe("none");
    expect(server.names()).toContain("bindExternal");
  });

  test("whose certificate or key cannot be used is refused before a dial", async () => {
    for (const [settings, sentence] of [
      [{ ...VERIFIED, caCert: "no certificate" }, "The CA certificate under SSL / TLS cannot be used"],
      [{ ...VERIFIED, clientCert: pair.cert, clientKey: "no key" }, "The client certificate and its key"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const { kind, message, server } = await opened({ tls }, { connection, tls: settings });
      expect(kind).toBe("config");
      expect(message).toStartWith(sentence);
      expect(server.connections).toBe(0);
    }
  });
});

describe("StartTLS", () => {
  const tls = { ...pair, starts: true };
  const line = { connection: START, tls: { ...VERIFIED } };

  // Security: a server that has none, or somebody between who says so, does not get the password.
  test("that the server refuses ends the open", async () => {
    const { kind, message, server } = await opened({}, line);
    expect({ kind, message }).toEqual({
      kind: "connection",
      message: "The server refused StartTLS. Nothing else was sent. The server says: unsupported",
    });
    expect(server.names()).toEqual(["startTls"]);
  });

  // Security: a byte that came in the clear behind the answer would be read as if TLS had protected it.
  test.each([
    ["an answer", resultAnswer(2, 0x61)],
    ["the first byte of one", Buffer.from([0x30])],
  ])("with %s behind its answer ends the open", async (_name, more) => {
    const { kind, message, server } = await opened(
      {
        tls,
        answers: ({ id, name }) => (name === "startTls" ? Buffer.concat([resultAnswer(id, 0x78), more]) : "usual"),
      },
      line,
    );
    expect(kind).toBe("connection");
    expect(message).toStartWith("This is no LDAP server");
    expect(server.names()).toEqual(["startTls"]);
  });

  test("behind which the server hangs up says so", async () => {
    const { message } = await opened(
      { answers: ({ id }) => resultAnswer(id, 0x78), send: (socket, bytes) => socket.end(bytes) },
      line,
    );
    expect(message).toBe("The server took StartTLS and closed the connection before TLS was up.");
  });
});

describe("the wrong port", () => {
  test("TLS on a port of plain LDAP says what it may be", async () => {
    const { kind, message } = await opened({}, { connection: SIGN_IN, tls: { ...VERIFIED } });
    expect(kind).toBe("connection");
    expect(message).toBe(
      "The server closed the connection at the start of TLS. This port may be for plain LDAP: choose StartTLS, or the port 636.",
    );
  });

  test("plain LDAP on a port of TLS says what it may be", async () => {
    const { kind, message } = await opened({ tls: { ...pair } }, { connection: SIGN_IN });
    expect(kind).toBe("connection");
    expect(message).toMatch(/may want TLS\.$|^This is no LDAP server/);
  });
});
