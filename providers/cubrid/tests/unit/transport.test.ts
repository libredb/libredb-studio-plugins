/** One socket's requests and answers, against a socket of the test's own: their turns, their state and stray bytes. */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Dialled } from "../../src/dial";
import { MalformedError } from "../../src/errors";
import { Transport } from "../../src/transport";
import { answerOf, int } from "../helpers/wire";

class OwnSocket extends EventEmitter {
  readonly written: Buffer[] = [];
  destroyed = false;
  write(bytes: Buffer): boolean {
    this.written.push(bytes);
    return true;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

function transportOn() {
  const socket = new OwnSocket();
  return { socket, transport: new Transport({ socket, localPort: 1 } as unknown as Dialled) };
}
const never = new AbortController().signal;
const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a request says the state the last answer carried", async () => {
  const { socket, transport } = transportOn();
  const first = transport.request(1, []);
  socket.emit("data", answerOf(int(0), Buffer.of(1, 2, 3, 4)));
  await first;
  void transport.request(2, []).catch(() => {});
  expect(socket.written.map((bytes) => bytes.subarray(4, 8).toString("hex"))).toEqual(["00ffffff", "01020304"]);
  transport.close();
});

test("bytes behind an answer in the same piece end the connection and are never read as part of one", async () => {
  const { socket, transport } = transportOn();
  const asked = transport.request(1, []).catch((error: unknown) => error);
  socket.emit("data", Buffer.concat([answerOf(int(0)), Buffer.of(7)]));
  expect(await asked).toBeInstanceOf(MalformedError);
  expect([socket.destroyed, transport.closed]).toEqual([true, true]);
});

test("one that is stopped while it waits lets nothing behind it go before the one that is out", async () => {
  const { socket, transport } = transportOn();
  const out = transport.inTurn(never, () => transport.request(1, []));
  const stop = new AbortController();
  const waiting = transport.inTurn(stop.signal, () => transport.request(2, [])).catch(() => "stopped");
  const behind = transport.inTurn(never, () => transport.request(3, []));
  await turn();
  stop.abort();
  expect(await waiting).toBe("stopped");
  await turn();
  const functions = () => socket.written.map((bytes) => bytes[8]);
  expect(functions()).toEqual([1]);
  socket.emit("data", answerOf(int(10)));
  await turn();
  expect(functions()).toEqual([1, 3]);
  socket.emit("data", answerOf(int(30)));
  expect([await out, await behind]).toMatchObject([{ result: 10 }, { result: 30 }]);
  transport.close();
});
