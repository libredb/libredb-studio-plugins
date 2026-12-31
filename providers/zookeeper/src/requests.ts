/**
 * The closed table of the requests this package can send, each with its number in the protocol and whether it writes.
 * A request is taken by its name here and by nothing else (client.ts), and the client of a read-only connection refuses
 * each row that writes.
 *
 * What is not here cannot be sent: no transaction of several operations, since a write among them would pass a gate
 * that looks at the type; no watch, which every record below states as the constant false; and no ephemeral node, whose
 * flags no record below holds.
 */
import type { AccessEntry, Identity, Stat } from "./records";
import { RecordReader, RecordWriter } from "./records";
import { frameOf } from "./frames";

interface Row {
  /** The number of the request's type; the first frame of a connection has none. */
  readonly type: number | undefined;
  /** The number of the request itself where the protocol fixes it, so that its reply is told apart. */
  readonly xid?: number;
  readonly writes: boolean;
}

const row = <const R extends Row>(values: R): Readonly<R> => Object.freeze(values);

export const ZOOKEEPER_REQUESTS = Object.freeze({
  connect: row({ type: undefined, writes: false }),
  auth: row({ type: 100, xid: -4, writes: false }),
  sasl: row({ type: 102, writes: false }),
  ping: row({ type: 11, xid: -2, writes: false }),
  close: row({ type: -11, writes: false }),
  exists: row({ type: 3, writes: false }),
  getData: row({ type: 4, writes: false }),
  getAcl: row({ type: 6, writes: false }),
  getChildren: row({ type: 12, writes: false }),
  count: row({ type: 104, writes: false }),
  whoami: row({ type: 107, writes: false }),
  create: row({ type: 15, writes: true }),
  createContainer: row({ type: 19, writes: true }),
  createTtl: row({ type: 21, writes: true }),
  setData: row({ type: 5, writes: true }),
  setAcl: row({ type: 7, writes: true }),
  delete: row({ type: 2, writes: true }),
});

export type RequestName = keyof typeof ZOOKEEPER_REQUESTS;

type OfNode<N extends RequestName> = { readonly name: N; readonly path: string };

export type NodeRead = OfNode<"exists" | "getData" | "getAcl" | "getChildren" | "count"> | { readonly name: "whoami" };

interface NewNode {
  readonly path: string;
  /** Null for a node without a value, which is not one with an empty value. */
  readonly data: Buffer | null;
  readonly access: readonly AccessEntry[];
}

export type NodeWrite =
  | (NewNode & { readonly name: "create"; readonly sequential: boolean })
  | (NewNode & { readonly name: "createContainer" })
  | (NewNode & { readonly name: "createTtl"; readonly sequential: boolean; readonly ttlMs: number })
  /** A version of -1 is any. */
  | (OfNode<"setData"> & { readonly data: Buffer; readonly version: number })
  | (OfNode<"setAcl"> & { readonly access: readonly AccessEntry[]; readonly version: number })
  | (OfNode<"delete"> & { readonly version: number });

/** What a call may ask for; the rest of the table belongs to the connection. */
export type NodeRequest = NodeRead | NodeWrite;

export type SessionRequest =
  | { readonly name: "auth"; readonly user: string; readonly password: string }
  | { readonly name: "sasl"; readonly token: Buffer }
  | { readonly name: "ping" | "close" };

export type ZookeeperRequest = NodeRequest | SessionRequest;

const FLAGS = { persistent: 0, sequential: 2, container: 4, ttl: 5, sequentialTtl: 6 } as const;

/** The record of each request behind its number and its type. */
function recordOf(request: ZookeeperRequest, to: RecordWriter): RecordWriter {
  switch (request.name) {
    case "auth":
      return to.int32(0).text("digest").text(`${request.user}:${request.password}`);
    case "sasl":
      return to.bytes(request.token);
    case "ping":
    case "close":
    case "whoami":
      return to;
    case "exists":
    case "getData":
    case "getChildren":
      return to.text(request.path).flag(false);
    case "getAcl":
    case "count":
      return to.text(request.path);
    case "create":
      return newNode(request, to).int32(request.sequential ? FLAGS.sequential : FLAGS.persistent);
    case "createContainer":
      return newNode(request, to).int32(FLAGS.container);
    case "createTtl":
      return newNode(request, to)
        .int32(request.sequential ? FLAGS.sequentialTtl : FLAGS.ttl)
        .int64(request.ttlMs);
    case "setData":
      return to.text(request.path).bytes(request.data).int32(request.version);
    case "setAcl":
      return to.text(request.path).accessList(request.access).int32(request.version);
    case "delete":
      return to.text(request.path).int32(request.version);
  }
}

const newNode = ({ path, data, access }: NewNode, to: RecordWriter): RecordWriter =>
  to.text(path).bytes(data).accessList(access);

/** The number a request goes out under: its own where the table fixes one, else `next`. */
export function xidOf({ name }: ZookeeperRequest, next: number): number {
  const fixed: Row = ZOOKEEPER_REQUESTS[name];
  return fixed.xid ?? next;
}

/** The frame of a request under the number `xid`. */
export function writeRequest(request: ZookeeperRequest, xid: number): Buffer {
  const { type } = ZOOKEEPER_REQUESTS[request.name];
  return frameOf(recordOf(request, new RecordWriter().int32(xid).int32(type)).done());
}

const NO_SESSION = Buffer.alloc(16);

/** The first frame of a connection: a new session that lasts `timeoutMs` without a word, on a server that writes. */
export function writeConnect(timeoutMs: number): Buffer {
  return frameOf(new RecordWriter().int32(0).int64(0).int32(timeoutMs).int64(0).bytes(NO_SESSION).flag(false).done());
}

export interface Answers {
  readonly auth: undefined;
  /** Null where the server has no token to answer with. */
  readonly sasl: Buffer | null;
  readonly ping: undefined;
  readonly close: undefined;
  readonly exists: Stat;
  readonly getData: { readonly data: Buffer | null; readonly stat: Stat };
  readonly getAcl: { readonly access: readonly AccessEntry[]; readonly stat: Stat };
  readonly getChildren: { readonly names: readonly string[]; readonly stat: Stat };
  readonly count: number;
  readonly whoami: readonly Identity[];
  readonly create: { readonly path: string; readonly stat: Stat };
  readonly createContainer: { readonly path: string; readonly stat: Stat };
  readonly createTtl: { readonly path: string; readonly stat: Stat };
  readonly setData: Stat;
  readonly setAcl: Stat;
  readonly delete: undefined;
}

const nothing = (): undefined => undefined;
const made = (from: RecordReader) => ({ path: from.text(), stat: from.stat() });

const READERS: { readonly [N in keyof Answers]: (from: RecordReader) => Answers[N] } = {
  auth: nothing,
  sasl: (from) => from.bytes(),
  ping: nothing,
  close: nothing,
  exists: (from) => from.stat(),
  getData: (from) => ({ data: from.bytes(), stat: from.stat() }),
  getAcl: (from) => ({ access: from.accessList(), stat: from.stat() }),
  getChildren: (from) => ({ names: from.names(), stat: from.stat() }),
  count: (from) => from.int32(),
  whoami: (from) => from.identities(),
  create: made,
  createContainer: made,
  createTtl: made,
  setData: (from) => from.stat(),
  setAcl: (from) => from.stat(),
  delete: nothing,
};

/** What the record of a reply says, which holds nothing beside it. `counted` is told of each list before it is made. */
export function readAnswer<N extends keyof Answers>(
  name: N,
  record: Buffer,
  counted?: (values: number) => void,
): Answers[N] {
  const from = new RecordReader(record, counted);
  const answer = READERS[name](from);
  from.end();
  return answer;
}

export interface Greeting {
  /** How long the session lasts without a word, in milliseconds. */
  readonly timeoutMs: number;
  /** Whether the server has lost its ensemble and only reads. */
  readonly readOnly: boolean;
}

/** The first frame of a server; an old one leaves out whether it only reads. */
export function readGreeting(frame: Buffer): Greeting {
  const from = new RecordReader(frame);
  from.int32();
  const timeoutMs = from.int32();
  from.int64();
  from.bytes();
  const readOnly = from.left > 0 && from.flag();
  from.end();
  return { timeoutMs, readOnly };
}

export interface Reply {
  readonly xid: number;
  readonly code: number;
  readonly record: Buffer;
}

/** The parts of a later frame; `xid` is that of the request it answers. */
export function readReply(frame: Buffer): Reply {
  const from = new RecordReader(frame);
  const xid = from.int32();
  from.int64();
  const code = from.int32();
  return { xid, code, record: frame.subarray(frame.length - from.left) };
}
