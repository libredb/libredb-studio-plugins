/**
 * The sentence of a refused sign-in for each product: a server's plain words are quoted, and a page it drew for a
 * browser is left out whole.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openHttpTransport } from "../../src/http-transport";
import { TRINO_DIALECTS, TrinoTransportError } from "../../src/transport";
import { loopbackEgress } from "../helpers/egress";
import { fetchHandlerServer, type FetchHandlerServer } from "../helpers/http-server";

const HOST = "sign-in.test";

let server: FetchHandlerServer;
let answer: { readonly status: number; readonly type?: string; readonly body: string };

beforeAll(async () => {
  server = await fetchHandlerServer(
    () =>
      new Response(new TextEncoder().encode(answer.body), {
        status: answer.status,
        headers: answer.type === undefined ? {} : { "content-type": answer.type },
      }),
  );
});

afterAll(() => server.close());

const PAGE =
  "<html>\n<head><title>Error 401 Access Denied: Invalid credentials</title></head><body>HTTP ERROR</body></html>";

describe.each(Object.values(TRINO_DIALECTS))("$displayName", (dialect) => {
  async function refusal(): Promise<{ category: string; message: string }> {
    const egress = loopbackEgress();
    const endpoint = { host: HOST, port: server.port, secure: false, identity: HOST, tunnelled: false };
    const transport = openHttpTransport(dialect, endpoint, (host) => egress.lookup(host));
    try {
      await transport.query("SELECT 1");
    } catch (error) {
      expect(error).toBeInstanceOf(TrinoTransportError);
      const { category, message } = error as TrinoTransportError;
      return { category, message };
    } finally {
      transport.close();
    }
    throw new Error("the transport answered where it had to fail");
  }

  test.each([
    ["by its content type", { status: 401, type: "text/html;charset=iso-8859-1", body: PAGE }],
    ["by its content type alone", { status: 401, type: "Text/HTML", body: "Access Denied" }],
    ["by its first character", { status: 401, body: PAGE }],
    ["by its first character under another type", { status: 401, type: "text/plain", body: ` \r\n\t${PAGE}` }],
    ["past much white space", { status: 401, body: `${" ".repeat(1_000_000)}${PAGE}` }],
  ])("tells a page, known %s, by the status and its reason alone", async (_, given) => {
    answer = given;
    expect(await refusal()).toEqual({
      category: "auth",
      message: `${dialect.displayName} refused the credentials (HTTP 401 Unauthorized)`,
    });
  });

  test("tells a page of a 403 by its own reason", async () => {
    answer = { status: 403, type: "text/html", body: PAGE };
    expect((await refusal()).message).toBe(`${dialect.displayName} refused the credentials (HTTP 403 Forbidden)`);
  });

  test.each([
    ["plain text", "text/plain", "Access Denied: Invalid credentials"],
    ["plain text that holds a tag", "text/plain", "Access Denied: <b>no</b>"],
    ["JSON", "application/json", '{"error":"Access Denied"}'],
  ])("quotes %s", async (_, type, body) => {
    answer = { status: 401, type, body };
    expect(await refusal()).toEqual({
      category: "auth",
      message: `${dialect.displayName} refused the credentials (HTTP 401): ${body}`,
    });
  });
});
