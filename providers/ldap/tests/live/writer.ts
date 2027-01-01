/**
 * A client for what the package cannot do: it changes entries, and it reads them by code of its own, so that what the
 * package answers is held against something else. It trusts its server and is for the live checks alone.
 */
import { connect, type Socket } from "node:net";
import { int, type Part, partsOf, tlv } from "../helpers/ldap-server";

export interface RawEntry {
  readonly dn: string;
  readonly attributes: ReadonlyMap<string, readonly Buffer[]>;
}

export interface Writer {
  /** Every entry from `base` on with every attribute of it, the operational ones too: by pages, or all at once. */
  read(base: string, isPaged?: boolean): Promise<readonly RawEntry[]>;
  add(dn: string, attributes: Readonly<Record<string, readonly string[]>>): Promise<void>;
  remove(dn: string): Promise<void>;
  rename(dn: string, name: string): Promise<void>;
  close(): void;
}

const PAGED = "1.2.840.113556.1.4.319";
const text = (part: Part | undefined): string => part?.body.toString("utf8") ?? "";
const list = (part: Part | undefined): readonly Part[] => partsOf(part?.body ?? Buffer.alloc(0));

function wholeSize(bytes: Buffer): number | undefined {
  const first = bytes[1];
  if (first === undefined) return undefined;
  const more = first < 128 ? 0 : first - 128;
  if (bytes.length < 2 + more) return undefined;
  return 2 + more + (more === 0 ? first : bytes.readUIntBE(2, more));
}

export async function openWriter(port: number, user: string, password: string): Promise<Writer> {
  const socket: Socket = connect({ host: "127.0.0.1", port, noDelay: true });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  let chunks: Buffer[] = [];
  let have = 0;
  let need: number | undefined;
  let id = 0;
  let take: (message: readonly Part[]) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  socket.on("error", (error) => fail(error));
  socket.on("close", () => fail(new Error("the server closed the writer's connection")));
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    have += chunk.length;
    for (;;) {
      if (need === undefined) {
        const all = Buffer.concat(chunks);
        chunks = [all];
        need = wholeSize(all);
      }
      if (need === undefined || have < need) return;
      const all = Buffer.concat(chunks);
      const message = all.subarray(0, need);
      chunks = [all.subarray(need)];
      have -= need;
      need = undefined;
      take(partsOf(partsOf(message)[0]?.body ?? Buffer.alloc(0)));
    }
  });

  /** Sends `operation` and hands each message of its answer to `each`, until the one that ends it. */
  function ask(operation: Buffer, controls?: Buffer, each?: (operation: Part) => void): Promise<readonly Part[]> {
    id += 1;
    return new Promise((resolve, reject) => {
      fail = reject;
      take = (message) => {
        const [, answer] = message;
        if (answer?.tag === 0x64) each?.(answer);
        else if (answer !== undefined && answer.tag !== 0x73) resolve(message);
      };
      socket.write(tlv(0x30, int(id), operation, ...(controls === undefined ? [] : [controls])));
    });
  }

  async function change(operation: Buffer): Promise<void> {
    const [, answer] = await ask(operation);
    const [code, , told] = list(answer);
    if (code?.body[0] !== 0) throw new Error(`the writer was refused with ${code?.body[0]}: ${text(told)}`);
  }

  await change(tlv(0x60, int(3), tlv(0x04, user), tlv(0x80, password)));
  return {
    async read(base, isPaged = true) {
      const entries: RawEntry[] = [];
      const search = tlv(
        0x63,
        ...[tlv(0x04, base), int(2, 0x0a), int(0, 0x0a), int(0), int(0), tlv(0x01, Buffer.from([0]))],
        ...[tlv(0x87, "objectClass"), tlv(0x30, tlv(0x04, "*"), tlv(0x04, "+"))],
      );
      let cookie = Buffer.alloc(0);
      do {
        const paged = tlv(0xa0, tlv(0x30, tlv(0x04, PAGED), tlv(0x04, tlv(0x30, int(200), tlv(0x04, cookie)))));
        // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
        const [, answer, controls] = await ask(search, isPaged ? paged : undefined, (found) => {
          const [dn, attributes] = partsOf(found.body);
          const named = list(attributes).map((each) => {
            const [name, values] = list(each);
            return [text(name), list(values).map(({ body }) => body)] as const;
          });
          entries.push({ dn: text(dn), attributes: new Map(named) });
        });
        const code = list(answer)[0]?.body[0];
        if (code !== 0) throw new Error(`the writer's read of ${base} ended with ${code}`);
        const value = list(controls).flatMap((control) => {
          const [name, ...rest] = list(control);
          return text(name) === PAGED ? rest.filter(({ tag }) => tag === 0x04) : [];
        })[0];
        cookie = Buffer.from(list(list(value)[0])[1]?.body ?? Buffer.alloc(0));
      } while (cookie.length > 0);
      return entries;
    },
    add: (dn, attributes) =>
      change(
        tlv(
          0x68,
          tlv(0x04, dn),
          tlv(
            0x30,
            ...Object.entries(attributes).map(([name, values]) =>
              tlv(0x30, tlv(0x04, name), tlv(0x31, ...values.map((value) => tlv(0x04, value)))),
            ),
          ),
        ),
      ),
    remove: (dn) => change(tlv(0x4a, dn)),
    rename: (dn, name) => change(tlv(0x6c, tlv(0x04, dn), tlv(0x04, name), tlv(0x01, Buffer.from([255])))),
    close: () => {
      fail = () => undefined;
      socket.destroy();
    },
  };
}
