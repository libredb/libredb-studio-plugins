/**
 * A small directory server on 127.0.0.1 for the tests. It reads what it is sent with a reader of its own, so that a
 * mistake of the package's writer is not read back by the same mistake, and it records each request. A script answers
 * in its place where a test wants another answer.
 */
import { createServer, type Server, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";

/** One element of BER with what stands in it. */
export interface Part {
  readonly tag: number;
  readonly body: Buffer;
}

export function tlv(tag: number, ...parts: readonly (Buffer | string)[]): Buffer {
  const body = Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "utf8") : part)));
  const { length } = body;
  if (length < 128) return Buffer.concat([Buffer.from([tag, length]), body]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(length);
  return Buffer.concat([Buffer.from([tag, 0x84]), size, body]);
}

export const int = (value: number, tag = 0x02): Buffer => {
  const bytes = Buffer.alloc(5);
  bytes.writeUIntBE(value, 1, 4);
  let from = 0;
  while (from < 4 && bytes[from] === 0 && (bytes[from + 1] as number) < 0x80) from += 1;
  return tlv(tag, bytes.subarray(from));
};

/** The element at the front of `bytes` and its whole length, or undefined where it is not whole yet. */
function front(bytes: Buffer): (Part & { readonly length: number }) | undefined {
  if (bytes.length < 2) return undefined;
  const [tag = 0, first = 0] = bytes;
  const more = first < 128 ? 0 : first - 128;
  if (bytes.length < 2 + more) return undefined;
  const size = more === 0 ? first : bytes.readUIntBE(2, more);
  const from = 2 + more;
  return bytes.length < from + size ? undefined : { tag, body: bytes.subarray(from, from + size), length: from + size };
}

export function partsOf(bytes: Buffer): readonly Part[] {
  const parts: Part[] = [];
  for (let rest = bytes; rest.length > 0;) {
    const part = front(rest);
    if (part === undefined) throw new Error("the package sent an element that is cut");
    parts.push(part);
    rest = rest.subarray(part.length);
  }
  return parts;
}

const numberOf = (part: Part | undefined): number =>
  part === undefined || part.body.length === 0 ? 0 : part.body.readIntBE(0, part.body.length);
const textOf = (part: Part | undefined): string => part?.body.toString("utf8") ?? "";

export interface Sent {
  readonly id: number;
  readonly tag: number;
  readonly name: "bind" | "bindExternal" | "startTls" | "whoAmI" | "search" | "unbind" | "other";
  readonly user: string;
  readonly password: string;
  readonly base: string;
  readonly scope: number;
  readonly sizeLimit: number;
  readonly timeLimit: number;
  readonly filter: Part;
  readonly attributes: readonly string[];
  /** The page that is asked for, undefined where the search asks for no pages. */
  readonly page: { readonly size: number; readonly cookie: Buffer } | undefined;
  readonly showsReferrals: boolean;
  /** Which of the server's connections it came on, from 0. */
  readonly connection: number;
  /** Whether it came under TLS. */
  readonly isProtected: boolean;
}

const NO_FILTER: Part = { tag: 0, body: Buffer.alloc(0) };
const EXTENDED: Readonly<Record<string, Sent["name"]>> = {
  "1.3.6.1.4.1.1466.20037": "startTls",
  "1.3.6.1.4.1.4203.1.11.3": "whoAmI",
};

function read(message: Part, connection: number, isProtected: boolean): Sent {
  const [id, operation, controls] = partsOf(message.body);
  const { tag, body } = operation as Part;
  const none = {
    id: numberOf(id),
    tag,
    user: "",
    password: "",
    base: "",
    scope: 0,
    sizeLimit: 0,
    timeLimit: 0,
    filter: NO_FILTER,
    attributes: [],
    page: undefined,
    showsReferrals: false,
    connection,
    isProtected,
  };
  if (tag === 0x42) return { ...none, name: "unbind" };
  const parts = partsOf(body);
  if (tag === 0x60) {
    const [, user, proof] = parts;
    const isSimple = proof?.tag === 0x80;
    return {
      ...none,
      name: isSimple ? "bind" : "bindExternal",
      user: textOf(user),
      password: isSimple ? textOf(proof) : "",
    };
  }
  if (tag === 0x77) return { ...none, name: EXTENDED[textOf(parts[0])] ?? "other" };
  if (tag !== 0x63) return { ...none, name: "other" };
  const [base, scope, , sizeLimit, timeLimit, , filter = NO_FILTER, attributes] = parts;
  const sent = new Map(
    (controls === undefined ? [] : partsOf(controls.body)).map((control) => {
      const [name, value] = partsOf(control.body);
      return [textOf(name), value] as const;
    }),
  );
  const paged = sent.get("1.2.840.113556.1.4.319");
  const [pageSize, cookie] = paged === undefined ? [] : partsOf((partsOf(paged.body)[0] as Part).body);
  return {
    ...none,
    name: "search",
    base: textOf(base),
    scope: numberOf(scope),
    sizeLimit: numberOf(sizeLimit),
    timeLimit: numberOf(timeLimit),
    filter,
    attributes: partsOf((attributes as Part).body).map(textOf),
    page: paged === undefined ? undefined : { size: numberOf(pageSize), cookie: cookie?.body ?? Buffer.alloc(0) },
    showsReferrals: sent.has("2.16.840.1.113730.3.4.2"),
  };
}

export type Values = readonly (string | Buffer)[];
export interface DirectoryEntry {
  readonly dn: string;
  readonly attributes: Readonly<Record<string, Values>>;
}

export const entryAnswer = (id: number, { dn, attributes }: DirectoryEntry): Buffer =>
  tlv(
    0x30,
    int(id),
    tlv(
      0x64,
      tlv(0x04, dn),
      tlv(
        0x30,
        ...Object.entries(attributes).map(([name, values]) =>
          tlv(0x30, tlv(0x04, name), tlv(0x31, ...values.map((value) => tlv(0x04, value)))),
        ),
      ),
    ),
  );

export const referenceAnswer = (id: number, ...addresses: readonly string[]): Buffer =>
  tlv(0x30, int(id), tlv(0x73, ...addresses.map((address) => tlv(0x04, address))));

export interface Ending {
  readonly code?: number;
  readonly matched?: string;
  readonly text?: string;
  readonly referrals?: readonly string[];
  /** What the next page is asked for with; empty is the last page. */
  readonly cookie?: string | Buffer;
  /** What an extended answer carries. */
  readonly value?: string;
  readonly name?: string;
}

/** The result of a request: its tag is 0x61 of a sign-in, 0x65 of a search and 0x78 of an extended request. */
export function resultAnswer(id: number, tag: number, ending: Ending = {}): Buffer {
  const { code = 0, matched = "", text = "", referrals = [], cookie, value, name } = ending;
  const control =
    cookie === undefined
      ? []
      : [tlv(0xa0, tlv(0x30, tlv(0x04, "1.2.840.113556.1.4.319"), tlv(0x04, tlv(0x30, int(0), tlv(0x04, cookie)))))];
  return tlv(
    0x30,
    int(id),
    tlv(
      tag,
      int(code, 0x0a),
      tlv(0x04, matched),
      tlv(0x04, text),
      ...(referrals.length === 0 ? [] : [tlv(0xa3, ...referrals.map((each) => tlv(0x04, each)))]),
      ...(name === undefined ? [] : [tlv(0x8a, name)]),
      ...(value === undefined ? [] : [tlv(0x8b, value)]),
    ),
    ...control,
  );
}

/** What a script answers: bytes, the answer the server gives by itself, nothing, or the end of the connection. */
export type Scripted = Buffer | readonly Buffer[] | "usual" | "silent" | "close";

export interface Script {
  readonly entries?: readonly DirectoryEntry[];
  /** The attributes of the server's own entry. */
  readonly root?: Readonly<Record<string, Values>>;
  readonly answers?: (sent: Sent, server: ScriptedServer) => Scripted | Promise<Scripted>;
  /** The most entries the server gives over the pages of one search, which then ends with code 4. */
  readonly mostEntries?: number;
  /** TLS from the first byte, or behind StartTLS. */
  readonly tls?: { readonly cert: string; readonly key: string; readonly ca?: string; readonly starts?: boolean };
  /** How the bytes of an answer are sent, whole unless it says otherwise. */
  readonly send?: (socket: Socket, bytes: Buffer) => void;
  /** What is sent at once to each connection. */
  readonly greeting?: Buffer;
}

export interface ScriptedServer {
  readonly port: number;
  readonly requests: readonly Sent[];
  /** The names of the requests in their order. */
  names(): readonly string[];
  searches(): readonly Sent[];
  readonly connections: number;
  /** The connections that are open now. */
  readonly open: number;
  /** Ends every connection from the server's side. */
  drop(): void;
  close(): Promise<void>;
}

/** No test needs as many requests: a package that asks for ever is stopped here. */
const MOST_REQUESTS = 2_000;

export const BASE = "dc=example,dc=test";
export const ROOT: Readonly<Record<string, Values>> = Object.freeze({
  objectClass: ["top"],
  namingContexts: [BASE],
  subschemaSubentry: ["cn=Subschema"],
  supportedControl: ["1.2.840.113556.1.4.319", "2.16.840.1.113730.3.4.2"],
  supportedLDAPVersion: ["3"],
});

/** The name above `dn`, which its first comma without a backslash begins. */
const above = (dn: string): string => /^(?:[^\\,]|\\[^])*,([^]*)$/.exec(dn)?.[1] ?? "";
const isBelow = (dn: string, base: string): boolean => dn === base || dn.endsWith(`,${base}`);

/** Whether `entry` is what `filter` asks for. A kind of item the tests do not use is an error of the test. */
function matches(filter: Part, entry: DirectoryEntry): boolean {
  const { tag, body } = filter;
  const has = (name: string): readonly string[] => {
    const found = Object.entries(entry.attributes).find(([each]) => each.toLowerCase() === name.toLowerCase());
    return (found?.[1] ?? []).map((value) => value.toString("latin1").toLowerCase());
  };
  const word = (part: Part | undefined): string => (part?.body.toString("latin1") ?? "").toLowerCase();
  if (tag === 0xa0) return partsOf(body).every((part) => matches(part, entry));
  if (tag === 0xa1) return partsOf(body).some((part) => matches(part, entry));
  if (tag === 0xa2) return !matches(partsOf(body)[0] as Part, entry);
  if (tag === 0x87) return body.toString("latin1").toLowerCase() === "objectclass" || has(body.toString()).length > 0;
  const [name, value] = partsOf(body);
  if (tag === 0xa3) return has(textOf(name)).includes(word(value));
  if (tag === 0xa4) {
    const [first] = partsOf((value as Part).body);
    return has(textOf(name)).some((each) => each.startsWith(word(first)));
  }
  throw new Error(`the stand-in has no filter ${tag.toString(16)}`);
}

/** `entry` with the attributes a search names, or all where it names none or asks for all. */
function shown(entry: DirectoryEntry, { attributes }: Sent): DirectoryEntry {
  if (attributes.length === 0 || attributes.some((name) => /^[*+@]/.test(name))) return entry;
  const named = new Set(attributes.map((name) => name.toLowerCase()));
  const kept = Object.entries(entry.attributes).filter(([name]) => named.has(name.toLowerCase()));
  return { dn: entry.dn, attributes: Object.fromEntries(kept) };
}

export async function ldapServer(script: Script = {}): Promise<ScriptedServer> {
  const { entries = [], root = ROOT, answers, mostEntries = Number.POSITIVE_INFINITY, tls, greeting } = script;
  const requests: Sent[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;

  function found(sent: Sent): readonly DirectoryEntry[] | undefined {
    if (sent.base === "" && sent.scope === 0) return [{ dn: "", attributes: root }];
    if (!entries.some(({ dn }) => isBelow(dn, sent.base))) return undefined;
    return entries
      .filter(({ dn }) =>
        sent.scope === 0 ? dn === sent.base : sent.scope === 1 ? above(dn) === sent.base : isBelow(dn, sent.base),
      )
      .filter((entry) => matches(sent.filter, entry));
  }

  function usual(sent: Sent): readonly Buffer[] {
    const { id, name, page } = sent;
    if (name === "bind" || name === "bindExternal") return [resultAnswer(id, 0x61)];
    if (name === "whoAmI") return [resultAnswer(id, 0x78, { value: `dn:${sent.user}` })];
    if (name !== "search") return [resultAnswer(id, 0x78, { code: 2, text: "unsupported" })];
    const all = found(sent);
    if (all === undefined) return [resultAnswer(id, 0x65, { code: 32 })];
    const from = page === undefined || page.cookie.length === 0 ? 0 : Number(page.cookie.toString());
    const most = Math.min(mostEntries, sent.sizeLimit === 0 ? Number.POSITIVE_INFINITY : sent.sizeLimit);
    const to = Math.min(from + (page?.size ?? Number.POSITIVE_INFINITY), all.length, most);
    const isCut = to === most && most < all.length && (to - from < (page?.size ?? 1) || to === from);
    const goesOn = page !== undefined && !isCut && to < all.length;
    return [
      ...all.slice(from, to).map((entry) => entryAnswer(id, shown(entry, sent))),
      resultAnswer(id, 0x65, {
        code: isCut ? 4 : 0,
        ...(page === undefined ? {} : { cookie: goesOn ? String(to) : "" }),
      }),
    ];
  }

  function serve(raw: Socket): void {
    const connection = connections;
    connections += 1;
    sockets.add(raw);
    raw.on("error", () => undefined);
    raw.on("close", () => sockets.delete(raw));
    const secured = (): TLSSocket =>
      new TLSSocket(raw, {
        isServer: true,
        secureContext: createSecureContext(tls),
        ...(tls?.ca === undefined ? {} : { requestCert: true, rejectUnauthorized: true }),
      });
    let socket: Socket = raw;
    let held = Buffer.alloc(0);
    let last = Promise.resolve();
    const send = (bytes: Buffer): void => {
      if (script.send === undefined) socket.write(bytes);
      else script.send(socket, bytes);
    };
    const answer = async (sent: Sent): Promise<void> => {
      if (sent.name === "unbind") {
        socket.end();
        return;
      }
      const given = (await answers?.(sent, server)) ?? "usual";
      if (given === "close") socket.destroy();
      if (given === "silent" || given === "close") return;
      if (given === "usual" && sent.name === "startTls" && tls?.starts === true) {
        raw.removeAllListeners("data");
        raw.write(resultAnswer(sent.id, 0x78));
        socket = secured();
        listen();
        return;
      }
      send(given === "usual" ? Buffer.concat(usual(sent)) : Buffer.isBuffer(given) ? given : Buffer.concat(given));
    };
    const listen = (): void => {
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        held = Buffer.concat([held, chunk]);
        // A server of plain LDAP hangs up where TLS begins.
        if (held[0] !== 0x30) return void socket.destroy();
        for (let message = front(held); message !== undefined; message = front(held)) {
          held = held.subarray(message.length);
          const sent = read(message, connection, socket instanceof TLSSocket);
          requests.push(sent);
          if (requests.length > MOST_REQUESTS) {
            socket.destroy();
            return;
          }
          last = last.then(() => answer(sent));
        }
      });
    };
    if (tls !== undefined && tls.starts !== true) socket = secured();
    listen();
    if (greeting !== undefined) send(greeting);
  }

  const listener: Server = createServer(serve);
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  const drop = (): void => {
    for (const socket of sockets) socket.destroy();
  };
  const server: ScriptedServer = {
    port: address.port,
    requests,
    names: () => requests.map(({ name }) => name),
    searches: () => requests.filter(({ name }) => name === "search"),
    get connections() {
      return connections;
    },
    get open() {
      return sockets.size;
    },
    drop,
    close: () =>
      new Promise((resolve) => {
        drop();
        listener.close(() => resolve());
      }),
  };
  return server;
}
