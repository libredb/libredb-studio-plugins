/** Every socket goes through the call's egress service, whose refusal reaches the caller as the very object. */
import { expect, test } from "bun:test";
import type { LookupFunction } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { CubridError, NO_EGRESS_SERVICE, toThrown } from "../../src/errors";
import { Session } from "../../src/session";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { startBroker } from "../helpers/broker";

const refusal = new Error("refused by the host");

/** A service whose lookup answers `error`. */
const answering = (error: Error): SocketEgress => ({
  lookup: () =>
    ((_host: string, _options: unknown, callback: (error: Error) => void) =>
      callback(error)) as unknown as LookupFunction,
});

/** Opens a connection to `host` through `egress` and answers what it ended with. */
async function dialled(host: string, port: number, egress: SocketEgress | undefined): Promise<unknown> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const session = await Session.open(endpointAt(port, { host, allowInsecureAuth: true }), egress, signal);
    await session.leave();
    return undefined;
  } catch (error) {
    return error;
  }
}

test("a call without the service opens no socket", async () => {
  const server = await startBroker();
  const error = await dialled("127.0.0.1", server.port, undefined);
  expect(error).toBeInstanceOf(CubridError);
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
  expect(toThrown(await dialled("169.254.169.254", 1, literal))).toBe(refusal);
  expect(asked[0]).toBe("169.254.169.254");
  expect(toThrown(await dialled("db.example.com", 1, answering(refusal)))).toBe(refusal);
});

test("a name no resolver knows is a server that could not be reached", async () => {
  const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND", syscall: "getaddrinfo" });
  expect(((await dialled("nowhere.example.com", 1, answering(unknown))) as CubridError).kind).toBe("connection");
});

test("every other socket asks the service again: to the port of a hand-over, and to stop a statement", async () => {
  const other = await startBroker({ handedOver: true });
  const broker = await startBroker({ greeting: other.port });
  const asked: string[] = [];
  const counting: SocketEgress = {
    lookup(host) {
      asked.push(host);
      return LOOPBACK_EGRESS.lookup(host);
    },
  };
  const session = await Session.open(endpointAt(broker.port), counting, AbortSignal.timeout(5_000));
  expect(asked).toEqual(["127.0.0.1", "127.0.0.1"]);
  await session.signal();
  expect(asked).toHaveLength(3);
  await session.leave();
  await Promise.all([broker.stop(), other.stop()]);
});
