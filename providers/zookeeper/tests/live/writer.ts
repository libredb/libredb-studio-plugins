/**
 * A client beside the package for the live check: it plants the nodes, some of which the package never makes, and
 * tells afterwards what is on the server. It speaks the protocol with code of its own, so that a mistake of the
 * package is not made twice.
 */
import { connect } from "node:net";
import { type Entry, NAMES, OPEN, Wire } from "../helpers/nodes";

const TYPES = Object.fromEntries(Object.entries(NAMES).map(([type, name]) => [name, Number(type)]));

export interface Reply {
  readonly code: number;
  readonly record: Buffer;
}

export interface Writer {
  /** Sends a request as its type and its record. */
  send(bytes: Buffer): Promise<Reply>;
  /** Sends a request by its name, and fails where the server refuses it. */
  ask(name: string, record?: Wire): Promise<Buffer>;
  create(path: string, data?: string | Buffer | null, access?: readonly Entry[], flags?: number): Promise<void>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  children(path: string): Promise<readonly string[]>;
  /** Every node below `path` with its data, its figures and its access list, as the server answers them. */
  everything(path: string): Promise<string>;
  close(): Promise<void>;
}

/** The answer of the server to one of its four-letter words. */
export function word(port: number, asked: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => socket.write(asked));
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (text: string) => (answer += text));
    socket.on("error", reject).on("close", () => resolve(answer));
  });
}

/** The number of sessions the server holds, for which it has to allow the word `dump`. */
export const sessionsOf = async (port: number): Promise<number> =>
  new Set((await word(port, "dump")).match(/0x[0-9a-f]{10,}/g)).size;

export async function openWriter(port: number, digest?: string): Promise<Writer> {
  const socket = connect({ host: "127.0.0.1", port, noDelay: true });
  const waiting: { resolve: (reply: Reply) => void; reject: (error: Error) => void }[] = [];
  let greeted = false;
  let bytes: Buffer[] = [];
  let held = 0;
  const greeting = Promise.withResolvers<void>();
  const fail = (): void => {
    const error = new Error("the server closed the connection of the live check");
    greeting.reject(error);
    for (const { reject } of waiting.splice(0)) reject(error);
  };
  socket.on("error", () => undefined).on("close", fail);
  socket.on("data", (chunk: Buffer) => {
    bytes.push(chunk);
    held += chunk.length;
    if (held < 4) return;
    let all = Buffer.concat(bytes);
    while (all.length >= 4 && all.length >= 4 + all.readInt32BE()) {
      const frame = all.subarray(4, 4 + all.readInt32BE());
      all = all.subarray(4 + frame.length);
      if (!greeted) {
        greeted = true;
        greeting.resolve();
      } else if (frame.readInt32BE() >= 0 || frame.readInt32BE() === -4) {
        waiting.shift()?.resolve({ code: frame.readInt32BE(12), record: Buffer.from(frame.subarray(16)) });
      }
    }
    bytes = [all];
    held = all.length;
  });
  socket.write(
    new Wire()
      .int(0)
      .long(0)
      .int(40_000)
      .long(0)
      .buffer(Buffer.alloc(16))
      .raw(Buffer.from([0]))
      .frame(),
  );
  await greeting.promise;
  let xid = 0;
  const write = (number: number, request: Buffer): void =>
    void socket.write(new Wire().int(number).raw(request).frame());
  const sent = (number: number, request: Buffer): Promise<Reply> =>
    new Promise((resolve, reject) => {
      waiting.push({ resolve, reject });
      write(number, request);
    });
  const send = (request: Buffer): Promise<Reply> => sent((xid += 1), request);
  const ask = async (name: string, record = new Wire()): Promise<Buffer> => {
    const reply = await send(
      new Wire()
        .int(TYPES[name] as number)
        .raw(record.done())
        .done(),
    );
    if (reply.code !== 0) throw new Error(`${name} was answered with ${reply.code}`);
    return reply.record;
  };
  const watched = (path: string): Wire => new Wire().string(path).raw(Buffer.from([0]));
  if (digest !== undefined) {
    const { code } = await sent(-4, new Wire().int(100).int(0).string("digest").string(digest).done());
    if (code !== 0) throw new Error(`the sign-in was answered with ${code}`);
  }
  const pings = setInterval(() => write(-2, new Wire().int(11).done()), 5_000);
  const names = (record: Buffer): string[] => {
    let at = 4;
    return Array.from({ length: record.readInt32BE() }, () => {
      const start = at + 4;
      at = start + record.readInt32BE(at);
      return record.toString("utf8", start, at);
    });
  };
  const children = async (path: string) => names(await ask("getChildren", watched(path)));
  return {
    send,
    ask,
    children,
    async create(path, data = null, access = OPEN, flags = 0) {
      const record = new Wire().string(path).buffer(data === null ? null : Buffer.from(data));
      record.int(access.length);
      for (const [permissions, scheme, id] of access) record.int(permissions).string(scheme).string(id);
      await ask("create", record.int(flags));
    },
    async delete(path) {
      await ask("delete", new Wire().string(path).int(-1));
    },
    async exists(path) {
      const { code } = await send(
        new Wire()
          .int(TYPES.exists as number)
          .raw(watched(path).done())
          .done(),
      );
      return code === 0;
    },
    async everything(path) {
      const found: string[] = [];
      const open = [path];
      for (let at = open.pop(); at !== undefined; at = open.pop()) {
        const [data, access] = [ask("getData", watched(at)), ask("getAcl", new Wire().string(at))];
        // oxlint-disable-next-line no-await-in-loop -- one node after another.
        found.push(`${at} ${(await data).toString("base64")} ${(await access).toString("base64")}`);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        for (const name of await children(at)) open.push(`${at === "/" ? "" : at}/${name}`);
      }
      return found.toSorted().join("\n");
    },
    async close() {
      clearInterval(pings);
      const over = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      write((xid += 1), new Wire().int(-11).done());
      await over;
    },
  };
}
