import { describe, expect, test } from "bun:test";
import type oracledb from "oracledb";
import { sessionClosedError } from "../../src/errors";
import { Lane } from "../../src/run";

/** A connection of a pool that ended: node-oracledb settles nothing that was under way on it. */
const closed = {} as oracledb.Connection;

describe("a lane whose connection the pool closed", () => {
  test("fails the call that is under way and each one that waits or comes later, for the same reason", async () => {
    const lane = new Lane(closed);
    const made: string[] = [];
    const never = lane.call(lane, () => {
      made.push("under way");
      return new Promise<void>(() => {});
    });
    const waiting = lane.call(lane, async () => void made.push("waiting"));
    const settled = Promise.allSettled([never, waiting]);
    await Bun.sleep(0);
    const reason = sessionClosedError();

    lane.end(reason);

    const later = lane.call(lane, async () => void made.push("later"));
    expect(await settled).toEqual([
      { status: "rejected", reason },
      { status: "rejected", reason },
    ]);
    expect(await later.catch((error: unknown) => error)).toBe(reason);
    expect(made).toEqual(["under way"]);
    await lane.idle();
  });

  test("does not wait for the round trip that follows a break", async () => {
    const { promise: pinged, resolve: tellPinged } = Promise.withResolvers<void>();
    const connection = {
      break: async () => {},
      ping: () => {
        tellPinged();
        return new Promise<void>(() => {});
      },
    } as Partial<oracledb.Connection> as oracledb.Connection;
    const lane = new Lane(connection);
    const call = Promise.withResolvers<void>();
    const broken = lane.call(lane, () => call.promise);
    await Bun.sleep(0);
    await lane.break(lane);
    call.resolve();
    await broken;
    await pinged;
    const waiting = lane.call(lane, async () => {}).catch((error: unknown) => error);
    const reason = sessionClosedError();

    lane.end(reason);

    expect(await waiting).toBe(reason);
    await lane.idle();
  });
});
