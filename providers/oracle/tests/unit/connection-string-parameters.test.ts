/**
 * What an Oracle connect string may state, held through the session's connect.
 *
 * TLS material is set in the connection's SSL / TLS settings, which hand node-oracledb the PEM text as its
 * `walletContent`. A connect string that names a wallet directory, as Easy Connect's `wallet_location` or a
 * descriptor's `MY_WALLET_DIRECTORY` or `WALLET_LOCATION`, in any spelling the driver reads (any letter case, spaces
 * inside the name, a quoted name), is refused before the driver is handed anything. `SYSTEM`,
 * which names the system's trust store and no directory, is not refused. Beside a TLS mode that encrypts, a string
 * that does not ask for TCPS at every address is refused, and beside one that checks the server's name, a string that
 * turns that check off, in any spelling the driver reads.
 *
 * The driver is the real node-oracledb in Thin mode; `createPool` is watched and passes through, and nothing listens
 * on the port the strings name.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import oracledb from "oracledb";
import { connectStringWithoutTcps, nameCheckRelaxedBesideMode, WALLET_DIRECTORY_REFUSED } from "../../src/connection";
import { DatabaseConfigError } from "../../src/errors";
import { OracleSession } from "../../src/session";
import { ORACLE_TEST_GRAMMAR } from "../helpers/grammar";
import { openContext } from "../helpers/open-context";

const createPool = spyOn(oracledb, "createPool");
const readFile = spyOn(fs, "readFile");

afterEach(() => {
  createPool.mockClear();
  readFile.mockClear();
});

afterAll(() => {
  createPool.mockRestore();
  readFile.mockRestore();
});

/** The rejection of `promise`, or a failed expectation when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

/** The paths `fs.readFile` was asked for that lie under `/x/`, the directory every string here names. */
function walletReads(): string[] {
  return readFile.mock.calls.map((args) => String(args[0])).filter((path) => path.startsWith("/x/"));
}

describe("a wallet directory named in the connect string", () => {
  for (const [form, connectionString] of [
    ["Easy Connect", "tcps://127.0.0.1:1/svc?wallet_location=/x/wallet"],
    ["Easy Connect, in another letter case", "tcps://127.0.0.1:1/svc?WALLET_LOCATION=/x/wallet"],
    [
      "a descriptor's MY_WALLET_DIRECTORY",
      "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))(CONNECT_DATA=(SERVICE_NAME=svc))" +
        "(SECURITY=(MY_WALLET_DIRECTORY=/x/wallet)))",
    ],
    [
      "a descriptor's WALLET_LOCATION",
      "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))(CONNECT_DATA=(SERVICE_NAME=svc))" +
        "(SECURITY=(wallet_location = /x/wallet)))",
    ],
    ["Easy Connect, with a space inside the name", "tcps://127.0.0.1:1/svc?wallet _location=/x/wallet"],
    ["Easy Connect, with a quoted name", 'tcps://127.0.0.1:1/svc?"wallet_location"=/x/wallet'],
    ["Easy Connect, after another parameter", "tcps://127.0.0.1:1/svc?sdu=8192& WALLET_LOCATION = /x/wallet"],
    [
      "a descriptor's quoted MY_WALLET_DIRECTORY",
      "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))(CONNECT_DATA=(SERVICE_NAME=svc))" +
        '(SECURITY=("MY_WALLET_DIRECTORY"=/x/wallet)))',
    ],
    [
      "a description in a description list",
      "(DESCRIPTION_LIST=(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))" +
        "(CONNECT_DATA=(SERVICE_NAME=svc))(SECURITY=(WALLET_LOCATION=/x/wallet))))",
    ],
  ] as const) {
    test(`${form} is refused before the driver is handed anything`, async () => {
      const session = new OracleSession(
        openContext({ connectionString, user: "app", password: "secret" }),
        ORACLE_TEST_GRAMMAR,
      );

      const failure = await rejection(session.connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(WALLET_DIRECTORY_REFUSED);
      expect(createPool).not.toHaveBeenCalled();
      expect(walletReads()).toEqual([]);
    });
  }

  test("the refusal says where TLS material is set", () => {
    expect(WALLET_DIRECTORY_REFUSED).toBe(
      "The connect string names a wallet directory (wallet_location, MY_WALLET_DIRECTORY or WALLET_LOCATION), which " +
        "Studio does not open. Remove it from the connect string and paste the certificate or key into the " +
        "connection's SSL / TLS settings instead.",
    );
  });

  test("a string with a wallet directory that the driver cannot read fails before the driver is handed it", async () => {
    const session = new OracleSession(
      openContext({
        connectionString: "tcps://127.0.0.1:1/svc?wallet_location=/x/wallet=x",
        user: "app",
        password: "secret",
      }),
      ORACLE_TEST_GRAMMAR,
    );

    await rejection(session.connect());

    expect(createPool).not.toHaveBeenCalled();
    expect(walletReads()).toEqual([]);
  });

  test("SYSTEM names the system's trust store, not a directory, and is handed to the driver", async () => {
    const session = new OracleSession(
      openContext({
        connectionString: "tcps://127.0.0.1:1/svc?wallet_location=SYSTEM",
        user: "app",
        password: "secret",
      }),
      ORACLE_TEST_GRAMMAR,
    );

    const failure = await rejection(session.connect());

    expect(failure).not.toBeInstanceOf(DatabaseConfigError);
    expect(createPool).toHaveBeenCalledTimes(1);
  });
});

/** A session over `connectionString` whose SSL / TLS settings choose `mode`. */
function sessionBeside(connectionString: string, mode: "require" | "verify-ca" | "verify-system" | "verify-full") {
  return new OracleSession(
    openContext({ connectionString, user: "app", password: "secret" }, { tls: { mode } }),
    ORACLE_TEST_GRAMMAR,
  );
}

const TCPS_DESCRIPTOR = (security: string) =>
  "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))(CONNECT_DATA=(SERVICE_NAME=svc))" +
  `(SECURITY=${security}))`;

describe("a connect string beside the TLS settings' mode", () => {
  for (const [form, connectionString] of [
    ["an Easy Connect string with no protocol", "127.0.0.1:1/svc"],
    ["an Easy Connect string over tcp://", "tcp://127.0.0.1:1/svc"],
    [
      "a descriptor over TCP",
      "(DESCRIPTION=(ADDRESS=(PROTOCOL=tcp)(HOST=127.0.0.1)(PORT=1))(CONNECT_DATA=(SERVICE_NAME=svc)))",
    ],
    [
      "a descriptor with one address over TCP",
      "(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCPS)(HOST=a)(PORT=1))(ADDRESS=(PROTOCOL=TCP)(HOST=b)(PORT=1)))" +
        "(CONNECT_DATA=(SERVICE_NAME=svc)))",
    ],
    ["a TNS alias", "db_high"],
  ] as const) {
    test(`${form} is refused beside require, before the driver is handed anything`, async () => {
      const failure = await rejection(sessionBeside(connectionString, "require").connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(connectStringWithoutTcps("require"));
      expect(createPool).not.toHaveBeenCalled();
    });
  }

  test("the refusal names the conflict", () => {
    expect(connectStringWithoutTcps("verify-full")).toBe(
      'The connect string does not ask for TCPS, and the connection\'s SSL / TLS settings choose "verify-full", ' +
        "which encrypts. Start the connect string with tcps:// or give each of its addresses (PROTOCOL=TCPS), or " +
        "choose disable under SSL / TLS.",
    );
  });

  for (const [parameter, connectionString] of [
    ["ssl_server_dn_match", "tcps://127.0.0.1:1/svc?ssl_server_dn_match=false"],
    ["TLS_SERVER_DN_MATCH", "tcps://127.0.0.1:1/svc?TLS_SERVER_DN_MATCH=off"],
    ["ssl_allow_weak_dn_match", "tcps://127.0.0.1:1/svc?ssl_allow_weak_dn_match=true"],
    ["SSL_SERVER_DN_MATCH", TCPS_DESCRIPTOR("(SSL_SERVER_DN_MATCH=no)")],
    ["tls_allow_weak_dn_match", TCPS_DESCRIPTOR("(tls_allow_weak_dn_match=yes)")],
    ["a space inside the name", "tcps://127.0.0.1:1/svc?ssl_server_dn _match=false"],
    ["a quoted name", 'tcps://127.0.0.1:1/svc?"ssl_server_dn_match"=false'],
    ["a quoted descriptor entry", TCPS_DESCRIPTOR('("SSL_SERVER_DN_MATCH"=off)')],
  ] as const) {
    test(`${parameter} that relaxes the name check is refused beside verify-full`, async () => {
      const failure = await rejection(sessionBeside(connectionString, "verify-full").connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(nameCheckRelaxedBesideMode("verify-full"));
      expect(createPool).not.toHaveBeenCalled();
    });
  }

  test("the name check refusal names the conflict", () => {
    expect(nameCheckRelaxedBesideMode("verify-system")).toBe(
      "The connect string turns off the check of the server's name (SSL_SERVER_DN_MATCH off, or " +
        'SSL_ALLOW_WEAK_DN_MATCH on), and the connection\'s SSL / TLS settings choose "verify-system", which checks ' +
        "it. Remove it from the connect string, or choose verify-ca or require under SSL / TLS.",
    );
  });

  for (const [form, connectionString, mode] of [
    ["a tcps:// string", "tcps://127.0.0.1:1/svc", "verify-full"],
    ["a TCPS descriptor that asks for the name check", TCPS_DESCRIPTOR("(SSL_SERVER_DN_MATCH=yes)"), "verify-full"],
    [
      "a string that relaxes the name check beside verify-ca",
      "tcps://127.0.0.1:1/svc?ssl_server_dn_match=false",
      "verify-ca",
    ],
  ] as const) {
    test(`${form} is handed to the driver`, async () => {
      const failure = await rejection(sessionBeside(connectionString, mode).connect());

      expect(failure).not.toBeInstanceOf(DatabaseConfigError);
      expect(createPool).toHaveBeenCalledTimes(1);
    });
  }

  test("where the settings choose no mode, a plain Easy Connect string is handed to the driver", async () => {
    const session = new OracleSession(
      openContext({ connectionString: "127.0.0.1:1/svc", user: "app", password: "secret" }),
      ORACLE_TEST_GRAMMAR,
    );

    await rejection(session.connect());

    expect(createPool).toHaveBeenCalledTimes(1);
  });
});
