/** The stream window against a server that sends, stays silent, never stops or breaks off. */
import { describe, expect, spyOn, test } from "bun:test";
import { readWindow } from "../../src/window";
import { IDS } from "../helpers/captured";
import { NEVER, status } from "../helpers/fake-server";
import { captures } from "../helpers/reads";

const METHOD = "InternalService.StreamDeviceEvents";
const entry = (index: number, body = "{}") => ({ id: `${index}-0`, description: "up", body });
const many = (count: number, body?: string) => Array.from({ length: count }, (_, index) => entry(index, body));
const bounds = (over: Partial<Parameters<typeof readWindow>[3]> = {}) => ({
  windowMs: 200,
  limit: 50,
  signal: new AbortController().signal,
  ...over,
});
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { code?: number }) => error,
  );

async function open(answer: unknown) {
  const { reads, server } = await captures(undefined, { [METHOD]: answer });
  return {
    server,
    read: (over?: Partial<Parameters<typeof readWindow>[3]>) =>
      readWindow(reads, METHOD, { dev_eui: IDS.device }, bounds(over)),
    async closed() {
      const end = Date.now() + 3_000;
      while (server.openStreams() > 0 && Date.now() < end) await Bun.sleep(5);
      return server.openStreams() === 0;
    },
  };
}

describe("the window", () => {
  test("ends with its time, answering what came in the order it came", async () => {
    const { read, closed } = await open(many(3));
    const started = Date.now();
    const { entries, end } = await read();
    expect(entries.map(({ id }) => id)).toEqual(["0-0", "1-0", "2-0"]);
    expect(end).toBe("time");
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(await closed()).toBe(true);
  });

  test("ends at its limit without waiting for its time", async () => {
    const { read, closed } = await open(many(20));
    const { entries, end } = await read({ limit: 5, windowMs: 20_000 });
    expect(entries).toHaveLength(5);
    expect(end).toBe("limit");
    expect(await closed()).toBe(true);
  });

  test("leaves no timer behind when it ends before its time", async () => {
    const { read } = await open(many(1));
    const started = spyOn(globalThis, "setTimeout");
    const cleared = spyOn(globalThis, "clearTimeout");
    try {
      await read({ limit: 1, windowMs: 19_997 });
      const at = started.mock.calls.findIndex(([, ms]) => ms === 19_997);
      expect(at).toBeGreaterThanOrEqual(0);
      const ended: unknown[] = cleared.mock.calls.map(([timer]) => timer);
      expect(ended).toContain(started.mock.results[at]?.value);
    } finally {
      started.mockRestore();
      cleared.mockRestore();
    }
  });

  test("ends past 8 MiB", async () => {
    const { read } = await open(many(24, JSON.stringify({ filler: "x".repeat(1024 * 1024) })));
    const { entries, end } = await read({ windowMs: 15_000 });
    expect(entries.length).toBeLessThanOrEqual(8);
    expect(end).toBe("bytes");
  });

  test("a silent stream is an empty window", async () => {
    const { read } = await open(NEVER);
    expect(await read()).toEqual({ entries: [], end: "time" });
  });

  test("the caller's signal ends it as a cancel", async () => {
    const { read, closed } = await open(many(2));
    const caller = new AbortController();
    const pending = failure(read({ windowMs: 20_000, signal: caller.signal }));
    await Bun.sleep(100);
    caller.abort();
    expect((await pending)?.code).toBe(1);
    expect(await closed()).toBe(true);
  });

  test("a stream the server refuses is an error, and code 4 from a proxy is its end", async () => {
    const refused = await open(() => {
      throw status(16);
    });
    expect((await failure(refused.read()))?.code).toBe(16);
    const cut = await open(() => {
      throw status(4);
    });
    expect(await cut.read()).toEqual({ entries: [], end: "server" });
  });
});
