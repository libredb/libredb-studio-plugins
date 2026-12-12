/**
 * A ClickHouse connection string's scheme beside the TLS mode of the connection's SSL / TLS settings, held through the
 * open.
 *
 * `http://` names a plaintext transport. Where the settings choose a mode that encrypts, such a string is refused
 * naming the mode before any transport is opened, rather than read over the mode. Where they choose none, the scheme
 * decides, as before; `https://` and `clickhouse://` beside a mode are opened over TLS.
 */
import { describe, expect, test } from "bun:test";
import { PROVIDER_ERROR_KEY, type ProviderErrorRecord } from "@libredb/provider-sdk/errors";
import { plainUrlBesideTlsMode } from "../../src/connection";
import { openSession } from "../../src/provider";
import { DB_HOST, jsonReply, openContext, scriptedServer } from "../helpers/scripted-server";

/** The record of a thrown provider error, or a failed expectation when it is not one. */
function recordOf(error: unknown): ProviderErrorRecord {
  const record = (error as { [PROVIDER_ERROR_KEY]?: ProviderErrorRecord })[PROVIDER_ERROR_KEY];
  if (record === undefined) throw new Error(`expected a provider error, got ${String(error)}`);
  return record;
}

/** The server that answers the open's probe. */
function server() {
  return scriptedServer(() => jsonReply([{ "1": 1 }]));
}

describe("an http:// connection string beside the TLS settings' mode", () => {
  for (const mode of ["require", "verify-ca", "verify-system", "verify-full"] as const) {
    test(`is refused beside ${mode}, before any transport is opened`, async () => {
      const scripted = server();
      let failure: unknown;
      try {
        await openSession(
          scripted.openTransport,
          openContext({ connection: { connectionString: `http://${DB_HOST}:8123/demo` }, tls: { mode } }),
        );
      } catch (error) {
        failure = error;
      }

      expect(recordOf(failure).kind).toBe("config");
      expect((failure as Error).message).toBe(plainUrlBesideTlsMode(mode));
      expect(scripted.endpoints).toEqual([]);
    });
  }

  test("the refusal names the conflict", () => {
    expect(plainUrlBesideTlsMode("verify-full")).toBe(
      "The connection string's http:// names a transport without TLS, and the connection's SSL / TLS settings " +
        'choose "verify-full", which encrypts. Write https:// or clickhouse:// in the connection string, or choose ' +
        "disable under SSL / TLS.",
    );
  });

  test("where the settings choose no mode, it is opened without TLS", async () => {
    const scripted = server();

    await openSession(
      scripted.openTransport,
      openContext({ connection: { connectionString: `http://${DB_HOST}:8123/demo` } }),
    );

    expect(scripted.endpoints.map(({ secure }) => secure)).toEqual([false]);
  });

  for (const scheme of ["https", "clickhouse"]) {
    test(`${scheme}:// beside require is opened over TLS`, async () => {
      const scripted = server();

      await openSession(
        scripted.openTransport,
        openContext({ connection: { connectionString: `${scheme}://${DB_HOST}:8443/demo` }, tls: { mode: "require" } }),
      );

      expect(scripted.endpoints.map(({ secure }) => secure)).toEqual([true]);
    });
  }
});
