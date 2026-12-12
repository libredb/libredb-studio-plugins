/**
 * What an Oracle connect string may state, held through the session's connect.
 *
 * TLS material is set in the connection's SSL / TLS settings, which hand node-oracledb the PEM text as its
 * `walletContent`. A connect string that names a wallet directory, as Easy Connect's `wallet_location` or a
 * descriptor's `MY_WALLET_DIRECTORY` or `WALLET_LOCATION`, in any spelling the driver reads (any letter case, spaces
 * inside the name, a quoted name), is refused before the driver is handed anything. `SYSTEM`,
 * which names the system's trust store and no directory, is not refused.
 *
 * The driver is the real node-oracledb in Thin mode; `createPool` is watched and passes through, and nothing listens
 * on the port the strings name.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import oracledb from "oracledb";
import { WALLET_DIRECTORY_REFUSED } from "../../src/connection";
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
