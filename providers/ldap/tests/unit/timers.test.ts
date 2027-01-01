/**
 * The timers a session leaves: one for an idle connection and one for each result that is held, none of which keeps a
 * process alive, and none after a failure or a close. The runtime's own timers are counted in their place, so this file stands alone.
 */
import { afterAll, expect, test } from "bun:test";
import { EVERY_ENTRY } from "../../src/filter";
import { createPositions } from "../../src/positions";
import { createKeptLevel } from "../../src/level";
import { readFew } from "../../src/search";
import { NOWHERE_ELSE } from "../../src/notices";
import type { Reader } from "../../src/client";
import { clientOf, failure, readerOn, scripted, timeOf, until } from "../helpers/line";

interface Counted {
  readonly hasRef: () => boolean;
}

const running = new Map<unknown, Counted>();
const own = { setTimeout, setInterval, clearTimeout, clearInterval };
const counting = <F extends (...args: never[]) => unknown>(start: F, once: boolean): F =>
  ((work: () => void, ...rest: unknown[]) => {
    const timer = (start as unknown as (...args: unknown[]) => Counted)(
      () => {
        if (once) running.delete(timer);
        work();
      },
      ...rest,
    );
    running.set(timer, timer);
    return timer;
  }) as unknown as F;
const ending = <F extends (...args: never[]) => unknown>(end: F): F =>
  ((timer: unknown) => {
    running.delete(timer);
    (end as unknown as (timer: unknown) => void)(timer);
  }) as unknown as F;

Object.assign(globalThis, {
  setTimeout: counting(setTimeout, true),
  setInterval: counting(setInterval, false),
  clearTimeout: ending(clearTimeout),
  clearInterval: ending(clearInterval),
});
afterAll(() => void Object.assign(globalThis, own));

const left = (): boolean[] => [...running.values()].map((timer) => timer.hasRef());

const readRoot = (reader: Reader) =>
  readFew(reader, { base: "", scope: "base", filter: EVERY_ENTRY.bytes, attributes: [] });

test("an idle connection has one, which keeps no process alive, and a closed session has none", async () => {
  const { client, reader } = await readerOn({});
  await readRoot(reader);
  expect(left()).toEqual([false]);
  client.close();
  expect(left().filter(Boolean)).toEqual([]);
});

test("a result that is held has one, and none once it is let go", async () => {
  const before = left().length;
  const positions = createPositions();
  const part = { from: 0, entries: [], rest: undefined, cut: undefined, atMost: undefined, elsewhere: NOWHERE_ELSE };
  positions.keep({ statement: "a", weight: 1, ...part });
  positions.keep({ statement: "a", weight: 1, ...part });
  positions.keep({ statement: "b", weight: 1, ...part });
  expect(left().slice(before)).toEqual([false, false]);
  positions.claim("b", 0);
  positions.clear();
  createKeptLevel();
  expect(left()).toHaveLength(before);
});

test("a failed open and a request that was stopped leave none", async () => {
  const before = left().length;
  const broken = await scripted({ greeting: Buffer.from("HTTP/1.1 400") });
  expect((await failure(readRoot(clientOf(broken.port).reader(timeOf())))).kind).toBe("connection");
  const slow = await scripted({ answers: () => "silent" });
  const stop = new AbortController();
  const waiting = failure(readRoot(clientOf(slow.port).reader(timeOf({ signal: stop.signal }))));
  await until(() => slow.names().length === 1);
  stop.abort();
  expect(await waiting).toMatchObject({ kind: "cancelled" });
  expect(left()).toHaveLength(before);
});
