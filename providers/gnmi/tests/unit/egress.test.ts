/** Every address the client dials is one the host's egress service answered, and its refusal is passed on as it is. */
import { afterEach, describe, expect, test } from "bun:test";
import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { loopbackEgress, refusingEgress } from "../helpers/egress";
import { startTarget, stopTargets } from "../helpers/fake-target";
import { impl, openContext, refusalOf, rejection } from "../helpers/served";

afterEach(stopTargets);

const open = (port: number, host: string, socketEgress: SocketEgress | null) =>
  impl.open(openContext({ host, port, allowInsecureAuth: true }, { socketEgress }));

describe("the host's egress service", () => {
  test("is asked for the target's name, and its answer is what is dialled", async () => {
    const { port, received } = await startTarget({});
    const egress = loopbackEgress();
    await open(port, "switch1.invalid", egress);
    expect(egress.asked).toEqual(["switch1.invalid"]);
    expect(received).toHaveLength(2);
  });

  test.each(["literal", "resolved"] as const)("a refusal (%s) reaches the caller as the very object", async (when) => {
    const { port, received } = await startTarget({});
    const refusal = new Error("refused by the host's address rule");
    expect(await rejection(open(port, "switch1.invalid", refusingEgress(refusal, when)))).toBe(refusal);
    expect(received).toEqual([]);
  });

  test("a call without the service dials nothing", async () => {
    const { port, received } = await startTarget({});
    expect(refusalOf(await rejection(open(port, "127.0.0.1", null))).kind).toBe("config");
    expect(received).toEqual([]);
  });

  test("a name nobody resolves is a connection failure and no refusal", async () => {
    const egress: SocketEgress = { lookup: () => lookup as unknown as LookupFunction };
    const refused = refusalOf(await rejection(open(9339, "switch1.invalid", egress)));
    expect(refused).toMatchObject({ kind: "connection", message: expect.stringContaining("could not be resolved") });
  });
});
