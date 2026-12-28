/** The served record on a server of the captures, both ended after the test. */
import { afterEach } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { capturedAnswers, IDS } from "./captured";
import type { Opening } from "./connection";
import { type Answers, type FakeServer, startFakeServer } from "./fake-server";
import { openRecord, type Served } from "./session";

export { refusalOf, type Served } from "./session";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server of the captures, `answers` in place of its own where they name a method. */
export async function captureServer(answers: Answers = {}): Promise<FakeServer> {
  const server = await startFakeServer({ ...capturedAnswers(), ...answers });
  cleanups.push(() => server.stop());
  return server;
}

/** Opens the record on `server` with the fixture's tenant, unless `opening` says another. */
export async function openServed(server: { readonly port: number }, opening: Opening = {}): Promise<Served> {
  const connection = { port: server.port, database: IDS.tenant, ...opening.connection };
  const session = await openRecord({ ...opening, connection });
  cleanups.push(session.close);
  return session;
}

/** A relay in front of `port` that counts the connections made to it and those still open. */
export async function countingRelay(port: number) {
  const open = new Set<Socket>();
  let accepted = 0;
  const relay = createServer((client) => {
    accepted++;
    open.add(client);
    const server = connect(port, "127.0.0.1");
    client.pipe(server).pipe(client);
    client.on("close", () => {
      open.delete(client);
      server.destroy();
    });
    for (const socket of [client, server]) socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    for (const client of open) client.destroy();
    relay.close();
  });
  return { port: (relay.address() as AddressInfo).port, accepted: () => accepted, open: () => open.size };
}
