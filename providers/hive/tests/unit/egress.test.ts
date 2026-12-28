/** Every socket goes through the call's egress service, whose refusal reaches the caller as the very object. */
import { describe, expect, test } from "bun:test";
import type { LookupFunction } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { HiveError, NO_EGRESS_SERVICE, toThrown } from "../../src/errors";
import { encodeCall } from "../../src/thrift/codec";
import { connect } from "../../src/transport";
import { endpointAt } from "../helpers/endpoint";
import { startHiveServer } from "../helpers/hive-server";

const refusal = new Error("refused by the host");

/** Dials `host` over `transport` through `egress` and answers what the call ended with. */
async function dialled(transport: string, host: string, port: number, egress: SocketEgress | undefined) {
  const signal = AbortSignal.timeout(5_000);
  const endpoint = endpointAt(port, { host, thriftTransport: transport, user: "alice" });
  try {
    await (await connect(endpoint, egress, signal)).call(encodeCall("Call", 1, []), signal);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe.each(["binary", "http"])("over %s", (transport) => {
  test("a call without the service opens no socket", async () => {
    const server = await startHiveServer({ mode: transport === "http" ? "http" : "sasl", answer: () => [] });
    const error = await dialled(transport, "127.0.0.1", server.port, undefined);
    expect(error).toBeInstanceOf(HiveError);
    expect((error as Error).message).toContain(NO_EGRESS_SERVICE);
    expect(server.connections.made).toBe(0);
    await server.stop();
  });

  test("a refusal of an address, given at once or by the lookup, is passed on as the very object", async () => {
    const asked: string[] = [];
    const literal: SocketEgress = {
      lookup(host) {
        asked.push(host);
        throw refusal;
      },
    };
    const resolved: SocketEgress = {
      lookup: () =>
        ((_host: string, _options: unknown, callback: (error: Error) => void) =>
          callback(refusal)) as unknown as LookupFunction,
    };
    expect(toThrown(await dialled(transport, "169.254.169.254", 1, literal))).toBe(refusal);
    expect(asked[0]).toBe("169.254.169.254");
    expect(toThrown(await dialled(transport, "db.example.com", 1, resolved))).toBe(refusal);
  });

  test("a name no resolver knows is a server that could not be reached", async () => {
    const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND", syscall: "getaddrinfo" });
    const egress: SocketEgress = {
      lookup: () =>
        ((_host: string, _options: unknown, callback: (error: Error) => void) =>
          callback(unknown)) as unknown as LookupFunction,
    };
    const error = await dialled(transport, "nowhere.example.com", 1, egress);
    expect((error as HiveError).kind).toBe("connection");
  });
});
