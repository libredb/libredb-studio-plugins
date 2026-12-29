/**
 * The timers a connection leaves: one while it is open, which does not keep a process alive, and none after a failed
 * open, a cut connection or a close. The runtime's own timers are counted in their place, so this file stands alone.
 */
import { afterAll, expect, test } from "bun:test";
import { clientOf, failure, readerOf, scripted, until } from "../helpers/line";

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

test("an open connection has one, which keeps no process alive, and a closed one has none", async () => {
  const client = clientOf((await scripted()).port);
  await readerOf(client).read({ name: "exists", path: "/" });
  expect(left()).toEqual([false]);
  await client.close();
  expect(left()).toEqual([]);
});

test("a failed open has none", async () => {
  for (const script of [{ closesUnanswered: true }, { greeting: null }, { greeting: Buffer.from("HTTP/1.1") }]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so that each is counted alone.
    const server = await scripted(script);
    const client = clientOf(server.port, { times: { openMs: 50 } });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await failure(readerOf(client).sessionTimeout())).kind).not.toBe("none");
    expect(left()).toEqual([]);
  }
});

test("a cut connection has none, and a read that was stopped has none", async () => {
  const server = await scripted({ answers: ({ path }) => (path === "/slow" ? "silent" : "usual") });
  const client = clientOf(server.port);
  const stop = new AbortController();
  await readerOf(client).sessionTimeout();
  const slow = failure(readerOf(client, { signal: stop.signal }).read({ name: "exists", path: "/slow" }));
  await until(() => server.names().length === 2);
  stop.abort();
  expect(await slow).toMatchObject({ kind: "cancelled" });
  expect(left()).toEqual([false]);
  server.drop();
  await until(() => server.open === 0);
  await Bun.sleep(5);
  expect(left()).toEqual([]);
});
