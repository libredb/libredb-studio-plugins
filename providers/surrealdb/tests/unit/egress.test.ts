/** Every address the client dials is one the host's egress service answered, and its refusal is passed on as it is. */
import { afterEach, describe, expect, test } from "bun:test";
import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { loopbackEgress, refusingEgress } from "../helpers/egress";
import { startServer, stopServers } from "../helpers/fake-server";
import { connectionTo, impl, openContext, refusalOf, rejection } from "../helpers/served";

afterEach(stopServers);

const open = (port: number, host: string, socketEgress: SocketEgress | null) =>
  impl.open(openContext({ ...connectionTo(port), host, allowInsecureAuth: true }, { socketEgress }));

describe("the host's egress service", () => {
  test("is asked for the server's name, and its answer is what is dialled", async () => {
    const { port, received } = await startServer({});
    const egress = loopbackEgress();
    await open(port, "db1.invalid", egress);
    expect(egress.asked).toEqual(["db1.invalid"]);
    expect(received).toHaveLength(2);
  });

  test.each(["literal", "resolved"] as const)("a refusal (%s) reaches the caller as the very object", async (when) => {
    const { port, received } = await startServer({});
    const refusal = new Error("refused by the host's address rule");
    expect(await rejection(open(port, "db1.invalid", refusingEgress(refusal, when)))).toBe(refusal);
    expect(received).toEqual([]);
  });

  test("a call without the service dials nothing", async () => {
    const { port, received } = await startServer({});
    expect(refusalOf(await rejection(open(port, "127.0.0.1", null))).kind).toBe("config");
    expect(received).toEqual([]);
  });

  test("a name nobody resolves is a connection failure and no refusal", async () => {
    const egress: SocketEgress = { lookup: () => lookup as unknown as LookupFunction };
    const refused = refusalOf(await rejection(open(8000, "db1.invalid", egress)));
    expect(refused).toMatchObject({ kind: "connection", message: expect.stringContaining("could not be resolved") });
  });
});
