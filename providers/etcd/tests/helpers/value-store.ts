/**
 * A key's stored values for the tests of the value as a file, both ways (content.ts, upload.ts): a store of revisions,
 * and that store served through the record.
 *
 * The store answers a `Range` and a `Txn` of one key as etcd v3.7.2 does: a read at a revision answers the key as it
 * stood then, one below the compact revision is refused whether the key changed or not, one of a key outside the
 * reader's grants is refused first, and a transaction whose compares hold makes its puts at the next revision, where a
 * put that keeps the lease of a key that is absent is refused.
 */
import type { OpenPolicy, UploadExpected } from "@libredb/provider-sdk/calls";
import {
  EtcdError,
  type EtcdKeyValue,
  type EtcdPermissionType,
  type EtcdRangeRequest,
  type EtcdTxnRequest,
  type EtcdTxnResponse,
} from "../../src/client";
import { createFakeEtcdClient } from "./fake-client";
import { KEY_SPACE_HEADER, permissionDenied } from "./key-space";
import { EDITOR, fakeWire, type Opening, served, servedProvider } from "./served";

const utf8 = (text: string) => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const COMPACTED = () => new EtcdError("compacted", "etcdserver: mvcc: required revision has been compacted", 11);

/** The store, its first write at revision 2 as etcd's is. */
export function valueStore() {
  // A key's writes, a deletion among them the tombstone etcd keeps: its revision and no key-value.
  const history = new Map<string, { readonly at: number; readonly kv?: EtcdKeyValue }[]>();
  let revision = 1;
  let compactRevision = 0;
  let readable: ((key: string) => boolean) | undefined;
  const header = () => ({ ...KEY_SPACE_HEADER, revision: String(revision) });
  const held = (key: string, at = revision) => history.get(key)?.findLast((entry) => entry.at <= at)?.kv;
  const put = (key: string, value: Uint8Array | string, lease = "0"): void => {
    revision += 1;
    const last = history.get(key)?.at(-1)?.kv;
    const kv = {
      key: utf8(key),
      value: typeof value === "string" ? utf8(value) : value,
      createRevision: last?.createRevision ?? String(revision),
      modRevision: String(revision),
      version: String(Number(last?.version ?? "0") + 1),
      lease,
    };
    history.set(key, [...(history.get(key) ?? []), { at: revision, kv }]);
  };
  return {
    put,
    /** The key as it stands now. */
    held: (key: string) => held(key),
    remove(key: string): void {
      revision += 1;
      history.set(key, [...(history.get(key) ?? []), { at: revision }]);
    },
    compact(): void {
      compactRevision = revision;
    },
    grant(rule: (key: string) => boolean): void {
      readable = rule;
    },
    range: async (request: EtcdRangeRequest) => {
      const key = textOf(request.key);
      if (readable?.(key) === false) throw permissionDenied();
      const at = request.revision === undefined ? revision : Number(request.revision);
      if (at < compactRevision) throw COMPACTED();
      const kv = held(key, at);
      return {
        header: header(),
        kvs: kv === undefined ? [] : [kv],
        more: false,
        count: kv === undefined ? "0" : "1",
      };
    },
    /** One transaction of mod revision compares and puts, the only one an upload sends. */
    txn: async ({ compare, success }: EtcdTxnRequest): Promise<EtcdTxnResponse> => {
      if (!compare.every(({ key, operand }) => (held(textOf(key))?.modRevision ?? "0") === operand)) {
        return { header: header(), succeeded: false, responses: [] };
      }
      for (const { op, request } of success) {
        if (op !== "put") throw new Error(`This store runs no ${op} in a transaction`);
        const key = textOf(request.key);
        const before = held(key);
        if (request.ignoreLease === true && before === undefined) {
          throw new EtcdError("invalid-argument", "etcdserver: key not found", 3);
        }
        put(key, request.value, request.ignoreLease === true ? before?.lease : request.lease);
      }
      return {
        header: header(),
        succeeded: true,
        responses: success.map(() => ({ op: "put", response: { header: header() } })),
      };
    },
  };
}

export type ValueStore = ReturnType<typeof valueStore>;

/**
 * The store served to `policy`, with authentication on, where `grant` is set, for a user `reader` who holds that right
 * on the keys under `/app/`. A function answers the right each time it is read, and the auth store then changes
 * before every read of it.
 */
export async function openedStore(
  etcd: ValueStore,
  policy: OpenPolicy = EDITOR,
  grant?: EtcdPermissionType | (() => EtcdPermissionType),
) {
  let authRevision = 5;
  const client = createFakeEtcdClient({
    authenticate: async () => {},
    authStatus: async () => {
      if (typeof grant === "function") authRevision += 1;
      return { enabled: grant !== undefined, authRevision: String(authRevision) };
    },
    userGet: async () => ["reader"],
    roleGet: async () => [
      { type: typeof grant === "function" ? grant() : (grant ?? "read"), key: utf8("/app/"), rangeEnd: utf8("/app0") },
    ],
    status: async () => ({
      header: KEY_SPACE_HEADER,
      version: "3.7.2",
      dbSize: "20480",
      dbSizeInUse: "16384",
      dbSizeQuota: "0",
      leader: "10276657743932975437",
      raftIndex: "40",
      raftTerm: "2",
      raftAppliedIndex: "40",
      errors: [],
      isLearner: false,
      storageVersion: "3.7.0",
    }),
    range: etcd.range,
    txn: etcd.txn,
    close: async () => {},
  });
  const opening: Opening = {
    policy,
    ...(grant === undefined
      ? {}
      : { connection: { user: "reader", password: crypto.randomUUID() }, tls: { mode: "require" as const } }),
  };
  const provider = servedProvider(opening, served({ loadWire: fakeWire(client).loadWire }));
  await provider.connect();
  const mark = client.calls.length;
  return {
    provider,
    stat: (key: string) => provider.statObjectContent([key], "key"),
    read: (key: string, revision: string, size: number, offset = 0, length = size) =>
      provider.readObjectContent({ path: [key], kind: "key", revision, size, offset, length }),
    look: (key: string) => provider.uploadObject({ action: "look", path: [key], kind: "key" }),
    whole: (key: string, expected: UploadExpected, bytes: Uint8Array, mediaType: string | null = null) =>
      provider.uploadObject({ action: "whole", path: [key], kind: "key", expected, mediaType, bytes }),
    /** Every call sent since the open: its method, and its request. */
    sent: () => client.calls.slice(mark).map((call) => [call.method, call.args[0]]),
    /** The options of every one of them. */
    options: () => client.calls.slice(mark).map((call) => call.args[1]),
  };
}
