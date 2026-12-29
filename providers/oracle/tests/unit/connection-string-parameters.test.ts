/**
 * What an Oracle connect string may state, held through the session's connect.
 *
 * TLS material is set in the connection's SSL / TLS settings, which hand node-oracledb the PEM text as its
 * `walletContent`. A connect string that names a wallet directory, as Easy Connect's `wallet_location` or a
 * descriptor's `MY_WALLET_DIRECTORY` or `WALLET_LOCATION`, in any spelling the driver reads (any letter case, spaces
 * inside the name, a quoted name), is refused before the driver is handed anything. `SYSTEM`,
 * which names the system's trust store and no directory, is not refused. Beside a TLS mode that encrypts, a string
 * that does not ask for TCPS at every address is refused, and beside one that checks the server's name, a string that
 * turns that check off, in any spelling the driver reads. The service name typed in a field is a name only: one that
 * holds a `?`, a `(` or a `)` is refused by its field.
 *
 * The driver is the real node-oracledb in Thin mode; `createPool` is watched and passes through, and nothing listens
 * on the port the connections name.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import oracledb from "oracledb";
import {
  connectStringInServiceName,
  connectStringWithoutTcps,
  encryptionOnlyBesideMode,
  nameCheckRelaxedBesideMode,
  TOKEN_AUTH_REFUSED,
  WALLET_DIRECTORY_REFUSED,
} from "../../src/connection";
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
// node-oracledb 26.2.0 reads TOKEN_AUTH from a connect string, in Thin mode: OAUTH reads the token from the file
// TOKEN_LOCATION names and OCI_TOKEN a token and a private key from ~/.oci/db-token, on the machine Studio runs on, and
// sends what it read to the server the string names (`_processTokenAuth` in lib/oracledb.js).
describe("token authentication named in the connect string", () => {
  for (const [form, connectionString] of [
    [
      "a descriptor's TOKEN_AUTH=OAUTH with a TOKEN_LOCATION",
      "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))(CONNECT_DATA=(SERVICE_NAME=svc))" +
        "(SECURITY=(TLS_SERVER_DN_MATCH=TRUE)(TOKEN_AUTH=OAUTH)(TOKEN_LOCATION=/x/token)))",
    ],
    ["Easy Connect's token_auth=oci_token", "tcps://127.0.0.1:1/svc?token_auth=oci_token&tls_server_dn_match=true"],
    [
      "a description in a description list, in another letter case",
      "(DESCRIPTION_LIST=(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=127.0.0.1)(PORT=1))" +
        "(CONNECT_DATA=(SERVICE_NAME=svc))(SECURITY=(tls_server_dn_match=true)(token_auth=azure_interactive))))",
    ],
  ] as const) {
    test(`${form} is refused before the driver is handed anything`, async () => {
      const session = new OracleSession(
        openContext({ connectionString, user: "app", password: "secret" }),
        ORACLE_TEST_GRAMMAR,
      );

      const failure = await rejection(session.connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(TOKEN_AUTH_REFUSED);
      expect(createPool).not.toHaveBeenCalled();
      expect(walletReads()).toEqual([]);
    });
  }

  test("the refusal says what the connection signs in with", () => {
    expect(TOKEN_AUTH_REFUSED).toBe(
      "The connect string asks for token authentication (TOKEN_AUTH), under which the driver reads a token from a " +
        "file or a cloud identity of the machine Studio runs on and sends it to the server the string names. Remove " +
        "TOKEN_AUTH and its settings from the connect string; the connection signs in with its user and password.",
    );
  });
});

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

  // node-oracledb 26.2.0 reads USE_EZ_TLS from a descriptor's SECURITY and, on a TCPS address with no wallet, connects
  // with `rejectUnauthorized: false` and no name check (ezTLS, `ntTcp.js`): the server's certificate is not checked.
  for (const [spelling, entry, mode] of [
    ["USE_EZ_TLS=TRUE", "(USE_EZ_TLS=TRUE)", "verify-full"],
    ["use_ez_tls=on", "(use_ez_tls=on)", "verify-system"],
    ["USE_EZ_TLS=yes", "(USE_EZ_TLS=yes)", "verify-ca"],
    ["a quoted USE_EZ_TLS", '("USE_EZ_TLS"=true)', "require"],
  ] as const) {
    test(`${spelling} is refused beside ${mode}, before the driver is handed anything`, async () => {
      const failure = await rejection(sessionBeside(TCPS_DESCRIPTOR(entry), mode).connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(encryptionOnlyBesideMode(mode));
      expect(createPool).not.toHaveBeenCalled();
    });
  }

  test("the encryption-only refusal names the conflict", () => {
    expect(encryptionOnlyBesideMode("require")).toBe(
      "The connect string asks for encryption-only TLS (USE_EZ_TLS on), under which the driver checks no certificate " +
        'of the server, and the connection\'s SSL / TLS settings choose "require", which checks it. Remove USE_EZ_TLS ' +
        "from the connect string, or choose disable under SSL / TLS.",
    );
  });

  test("USE_EZ_TLS off beside verify-full is handed to the driver", async () => {
    const failure = await rejection(sessionBeside(TCPS_DESCRIPTOR("(USE_EZ_TLS=false)"), "verify-full").connect());

    expect(failure).not.toBeInstanceOf(DatabaseConfigError);
    expect(createPool).toHaveBeenCalledTimes(1);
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

/** A session over `fields` beside a host and a port on which nothing listens, with `overrides` of the open's context. */
function sessionOver(fields: Record<string, string>, overrides: Parameters<typeof openContext>[1] = {}) {
  return new OracleSession(
    openContext({ host: "127.0.0.1", port: 1, user: "app", password: "secret", ...fields }, overrides),
    ORACLE_TEST_GRAMMAR,
  );
}

describe("the service name typed in a field", () => {
  const TUNNEL = { tunnelFarEnd: { host: "db.far.example.test", port: 1521 } };

  for (const [form, fields, overrides, label, character] of [
    ["a ? in Service Name", { serviceName: "ORCL?sdu=8192" }, {}, "Service Name", "?"],
    ["a ( in Service Name", { serviceName: "ORCL(SID=x" }, {}, "Service Name", "("],
    ["a ) in Service Name", { serviceName: "ORCL)" }, {}, "Service Name", ")"],
    ["a ? in Database Name", { database: "APPDB?sdu=8192" }, {}, "Database Name", "?"],
    ["a ( in Database Name", { database: "APPDB(SID=x" }, {}, "Database Name", "("],
    ["a ) in Database Name", { serviceName: "", database: "APPDB)" }, {}, "Database Name", ")"],
    [
      "a ? in Database Name beside a blank Service Name",
      { serviceName: " ", database: "APPDB?" },
      {},
      "Database Name",
      "?",
    ],
    ["the first of several", { serviceName: "ORCL)?(" }, {}, "Service Name", ")"],
    [
      "a ? in Service Name beside a plain Database Name",
      { serviceName: "ORCL?", database: "APPDB" },
      {},
      "Service Name",
      "?",
    ],
    ["a ? beside an SSH tunnel", { serviceName: "ORCL?sdu=8192" }, TUNNEL, "Service Name", "?"],
    ["a ? beside verify-full", { serviceName: "ORCL?sdu=8192" }, { tls: { mode: "verify-full" } }, "Service Name", "?"],
  ] as const) {
    test(`${form} is refused before the driver is handed anything`, async () => {
      const failure = await rejection(sessionOver(fields, overrides).connect());

      expect(failure).toBeInstanceOf(DatabaseConfigError);
      expect((failure as Error).message).toBe(connectStringInServiceName(label, character));
      expect(createPool).not.toHaveBeenCalled();
    });
  }

  test("the refusal names the field and the character", () => {
    expect(connectStringInServiceName("Service Name", "?")).toBe(
      'Service Name holds "?", which belongs to a connect string and not to a service name. Write only the service ' +
        "name there.",
    );
    expect(connectStringInServiceName("Database Name", "(")).toBe(
      'Database Name holds "(", which belongs to a connect string and not to a service name. Write only the service ' +
        "name there.",
    );
  });

  for (const [form, fields, overrides, dialled] of [
    ["ORCL", { serviceName: "ORCL" }, {}, "127.0.0.1:1/ORCL"],
    ["orcl.example.com", { serviceName: "orcl.example.com" }, {}, "127.0.0.1:1/orcl.example.com"],
    ["ORCL:dedicated", { serviceName: "ORCL:dedicated" }, {}, "127.0.0.1:1/ORCL:dedicated"],
    ["ORCL/instance1", { serviceName: "ORCL/instance1" }, {}, "127.0.0.1:1/ORCL/instance1"],
    ["ORCL through an SSH tunnel", { serviceName: "ORCL" }, TUNNEL, "127.0.0.1:1/ORCL"],
    [
      "a plain Service Name beside a Database Name that holds a ?",
      { serviceName: "ORCL", database: "APPDB?sdu=8192" },
      {},
      "127.0.0.1:1/ORCL",
    ],
  ] as const) {
    test(`${form} is dialled as written`, async () => {
      const failure = await rejection(sessionOver(fields, overrides).connect());

      expect(failure).not.toBeInstanceOf(DatabaseConfigError);
      expect(createPool).toHaveBeenCalledTimes(1);
      expect(createPool.mock.calls[0]?.[0]).toMatchObject({ connectString: dialled });
    });
  }
});
