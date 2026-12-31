/** A way to a port of this machine on which every byte takes `ms` longer, in both directions. */
import { type AddressInfo, connect, createServer, type Socket } from "node:net";

export interface Relay {
  readonly port: number;
  close(): Promise<void>;
}

export async function relay(port: number, ms: number): Promise<Relay> {
  const sockets = new Set<Socket>();
  const later = (from: Socket, to: Socket): void => {
    from.on("data", (bytes) => setTimeout(() => to.destroyed || to.write(bytes), ms));
    from.on("close", () => setTimeout(() => to.destroy(), ms));
    from.on("error", () => undefined);
  };
  const server = createServer((near) => {
    const far = connect(port, "127.0.0.1");
    sockets.add(near).add(far);
    later(near, far);
    later(far, near);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
