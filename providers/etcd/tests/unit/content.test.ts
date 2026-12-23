/**
 * A key's value handed over as a file (`objects.content`, #152), through the served record: what `stat` states and
 * `read` cuts, the keys withheld and refused, and what a value changed or compacted between the two answers.
 *
 * The server is a store of revisions that answers a `Range` as etcd v3.7.2 does: a read at a revision answers the key
 * as it stood then, one below the compact revision is refused whether the key changed or not, and one of a key outside
 * the reader's grants is refused first.
 */
import { describe, expect, test } from "bun:test";
import { CallRefusalError, type ContentRequest } from "@libredb/provider-sdk/calls";
import { type EtcdKeyValue, EtcdError, type EtcdRangeRequest } from "../../src/client";
import { contentFileName } from "../../src/content";
import { INT64_MAX } from "../../src/keys";
import { QueryError } from "../../src/kinds";
import { createFakeEtcdClient } from "../helpers/fake-client";
import { KEY_SPACE_HEADER, permissionDenied } from "../helpers/key-space";
import {
  AGENT_METADATA,
  AGENT_STATEMENTS,
  callContext,
  EDITOR,
  fakeWire,
  type Opening,
  READ_ONLY_CONNECTION,
  refusalOf,
  rejection,
  served,
  servedProvider,
} from "../helpers/served";

const PROFILE_REFUSED =
  "An etcd handle opened for agent mode answers only the agent's metadata reads, through queryReadOnly, and lists no key, value or key range.";
const utf8 = (text: string) => new TextEncoder().encode(text);
const COMPACTED = () => new EtcdError("compacted", "etcdserver: mvcc: required revision has been compacted", 11);

/** Every byte value twice over and three more: no text, and no whole number of ranges. */
const BINARY = Uint8Array.from({ length: 515 }, (_, index) => index % 256);

/** The store, its first write at revision 2 as etcd's is. */
function store() {
  // A key's writes, a deletion among them the tombstone etcd keeps: its revision and no key-value.
  const history = new Map<string, { readonly at: number; readonly kv?: EtcdKeyValue }[]>();
  let revision = 1;
  let compactRevision = 0;
  let readable: ((key: string) => boolean) | undefined;
  return {
    put(key: string, value: Uint8Array | string): void {
      revision += 1;
      const before = history.get(key) ?? [];
      const last = before.at(-1)?.kv;
      const kv = {
        key: utf8(key),
        value: typeof value === "string" ? utf8(value) : value,
        createRevision: last?.createRevision ?? String(revision),
        modRevision: String(revision),
        version: String(Number(last?.version ?? "0") + 1),
        lease: "0",
      };
      history.set(key, [...before, { at: revision, kv }]);
    },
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
      const key = new TextDecoder().decode(request.key);
      if (readable?.(key) === false) throw permissionDenied();
      const at = request.revision === undefined ? revision : Number(request.revision);
      if (at < compactRevision) throw COMPACTED();
      const kv = history.get(key)?.findLast((entry) => entry.at <= at)?.kv;
      return {
        header: { ...KEY_SPACE_HEADER, revision: String(revision) },
        kvs: kv === undefined ? [] : [kv],
        more: false,
        count: kv === undefined ? "0" : "1",
      };
    },
  };
}

/** The store served to `policy`, with authentication on for a reader where `reader` is set. */
async function opened(etcd: ReturnType<typeof store>, policy = EDITOR, reader = false) {
  const client = createFakeEtcdClient({
    authenticate: async () => {},
    authStatus: async () => ({ enabled: reader, authRevision: "5" }),
    userGet: async () => ["reader"],
    roleGet: async () => [{ type: "read", key: utf8("/app/"), rangeEnd: utf8("/app0") }],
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
    close: async () => {},
  });
  const opening: Opening = {
    policy,
    ...(reader
      ? { connection: { user: "reader", password: crypto.randomUUID() }, tls: { mode: "require" as const } }
      : {}),
  };
  const provider = servedProvider(opening, served({ loadWire: fakeWire(client).loadWire }));
  await provider.connect();
  const mark = client.calls.length;
  return {
    provider,
    stat: (key: string) => provider.statObjectContent([key], "key"),
    read: (key: string, revision: string, size: number, offset = 0, length = size) =>
      provider.readObjectContent({ path: [key], kind: "key", revision, size, offset, length }),
    /** Every call sent since the open: its method, and its request. */
    sent: () => client.calls.slice(mark).map((call) => [call.method, call.args[0]]),
    /** The options of every one of them. */
    options: () => client.calls.slice(mark).map((call) => call.args[1]),
  };
}

describe("a key's value as a file", () => {
  test("a binary value is saved byte for byte in ranges, each read at the revision the stat answered", async () => {
    const etcd = store();
    etcd.put("/app/logo.png", BINARY);
    const { stat, read, sent } = await opened(etcd);
    expect(await stat("/app/logo.png")).toEqual({
      size: 515,
      revision: "2",
      fileName: "logo.png",
      mediaType: null,
    });
    const ranges = await Promise.all([0, 200, 400].map((offset) => read("/app/logo.png", "2", 515, offset, 200)));
    const saved = Buffer.concat(ranges.map((range) => (range as { readonly bytes: Uint8Array }).bytes));
    expect(saved.equals(BINARY)).toBe(true);
    const key = utf8("/app/logo.png");
    expect(sent()).toEqual([
      ["range", { key, limit: 1 }],
      ["range", { key, limit: 1, revision: "2" }],
      ["range", { key, limit: 1, revision: "2" }],
      ["range", { key, limit: 1, revision: "2" }],
    ]);
  });

  test("a key written more than once is saved as its last write left it", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "old");
    etcd.put("/app/cfg", "new");
    const { stat, read } = await opened(etcd);
    expect(await stat("/app/cfg")).toMatchObject({ revision: "3" });
    expect(await read("/app/cfg", "3", 3)).toEqual({ bytes: utf8("new") });
  });

  test("the stat and each range carry the call's own cancel signal and deadline", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "on");
    const { stat, read, options } = await opened(etcd);
    await stat("/app/cfg");
    await read("/app/cfg", "2", 2);
    const bounded = { signal: expect.any(AbortSignal), deadline: expect.any(Number) };
    expect(options()).toEqual([bounded, bounded]);
  });

  test("an empty value is a file of no bytes", async () => {
    const etcd = store();
    etcd.put("/app/empty", "");
    const { stat } = await opened(etcd);
    expect(await stat("/app/empty")).toEqual({ size: 0, revision: "2", fileName: "empty", mediaType: null });
  });

  test("a read-only connection still saves a value", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "on");
    const { read } = await opened(etcd, READ_ONLY_CONNECTION);
    expect(await read("/app/cfg", "2", 2)).toEqual({ bytes: utf8("on") });
  });

  test("a key etcd does not hold is refused as its Source is", async () => {
    const { provider, stat } = await opened(store());
    const refused = await rejection(stat("/app/none"));
    expect(refused).toEqual(new QueryError("etcd holds no key /app/none"));
    expect(refused).toEqual(await rejection(provider.readObjectSource(["/app/none"], "key")));
  });

  test("a path that names no key, and a revision no stat answers, are refused before anything is sent", async () => {
    const { stat, read, sent } = await opened(store());
    expect(await rejection(stat("\uD800"))).toBeInstanceOf(QueryError);
    // etcd reads revision 0 and below as the newest one.
    const revisions = ["0", "-1", "02", "2 ", "latest", String(INT64_MAX + BigInt(1))];
    const refusals = await Promise.all(revisions.map((revision) => rejection(read("/app/cfg", revision, 1))));
    for (const refused of refusals) {
      expect(refused).toEqual(new QueryError("The revision is not one a key's stat answered, so nothing was read."));
    }
    expect(sent()).toEqual([]);
  });
});

describe("a read etcd does not answer", () => {
  test("a lost connection is raised with its kind by the stat and the read, never answered as unavailable", async () => {
    const lost = async () => {
      throw new EtcdError("unavailable", "14 UNAVAILABLE: connect ECONNREFUSED");
    };
    const { provider } = await opened({ ...store(), range: lost });
    // The record's own answer, as the host reads it: the helper's calls take the error record off.
    const content = (request: ContentRequest) =>
      rejection(provider.record.objects?.content?.(provider.opened().handle, request, callContext()));
    const key = { path: ["/app/cfg"], kind: "key" };
    const refusals = [
      await content({ action: "stat", ...key }),
      await content({ action: "read", ...key, revision: "2", size: 2, offset: 0, length: 2 }),
    ];
    expect(refusals.map((refused) => refusalOf(refused).kind)).toEqual(["connection", "connection"]);
  });
});

describe("a value changed between the stat and the read", () => {
  test("a changed, a deleted and a created again key still answer the bytes the stat stated, while etcd keeps them", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "old");
    const { read } = await opened(etcd);
    etcd.put("/app/cfg", "newer");
    expect(await read("/app/cfg", "2", 3)).toEqual({ bytes: utf8("old") });
    etcd.remove("/app/cfg");
    expect(await read("/app/cfg", "2", 3)).toEqual({ bytes: utf8("old") });
    etcd.put("/app/cfg", "again");
    expect(await read("/app/cfg", "2", 3)).toEqual({ bytes: utf8("old") });
  });

  test("a changed or deleted key whose stated revision was compacted answers changed", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "old");
    etcd.put("/app/gone", "old");
    const { read } = await opened(etcd);
    etcd.put("/app/cfg", "new");
    etcd.remove("/app/gone");
    etcd.compact();
    expect(await read("/app/cfg", "2", 3)).toEqual({ changed: true });
    expect(await read("/app/gone", "3", 3)).toEqual({ changed: true });
  });

  test("an unchanged key older than the compact revision is still saved: it is read as it stands now", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "same");
    etcd.put("/app/other", "x");
    etcd.compact();
    const { stat, read, sent } = await opened(etcd);
    expect(await stat("/app/cfg")).toMatchObject({ revision: "2" });
    expect(await read("/app/cfg", "2", 4)).toEqual({ bytes: utf8("same") });
    const key = utf8("/app/cfg");
    expect(sent().slice(1)).toEqual([
      ["range", { key, limit: 1, revision: "2" }],
      ["range", { key, limit: 1 }],
    ]);
  });

  test("a revision at which the key was last written earlier is not the stated one, so it answers changed", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "one");
    etcd.put("/app/other", "x");
    const { read } = await opened(etcd);
    expect(await read("/app/cfg", "3", 3)).toEqual({ changed: true });
  });
});

describe("what is withheld on every surface is withheld here", () => {
  test.each(["/registry/secrets/default/db", "bootstrap/token"])(
    "%s is refused in one sentence by the stat and the read, with nothing sent",
    async (key) => {
      const etcd = store();
      etcd.put(key, "hunter2");
      const { stat, read, sent } = await opened(etcd);
      expect(await stat(key)).toEqual({ unavailable: "Kubernetes secret" });
      expect(await rejection(read(key, "2", 7))).toEqual(new QueryError("Kubernetes secret"));
      expect(sent()).toEqual([]);
    },
  );

  test.each([
    ["an encrypted value", "k8s:enc:aescbc:v1:key1:hunter2", "Kubernetes encrypted (aescbc, key1), 30 bytes"],
    ["a protobuf envelope", "k8s\u0000hunter2", "Kubernetes protobuf, 11 bytes"],
  ])("%s is refused by the stat and the read in the Source tab's sentence", async (_, value, sentence) => {
    const etcd = store();
    etcd.put("/tenant-a/cm", value);
    const { provider, stat, read } = await opened(etcd);
    expect((await provider.readObjectSource(["/tenant-a/cm"], "key")).parts[0]).toMatchObject({
      unavailable: sentence,
    });
    expect(await stat("/tenant-a/cm")).toEqual({ unavailable: sentence });
    expect(await rejection(read("/tenant-a/cm", "2", value.length))).toEqual(new QueryError(sentence));
  });
});

describe("who may not read it", () => {
  test("a key outside the user's grants is refused in the Source tab's words, by the stat and in the middle of a read", async () => {
    const etcd = store();
    etcd.put("/cfg/x", "v");
    etcd.grant((key) => key.startsWith("/app/"));
    const { provider, stat, read, sent } = await opened(etcd, EDITOR, true);
    const source = (await rejection(provider.readObjectSource(["/cfg/x"], "key"))) as Error;
    expect(source.message).toContain("etcd refused the get on /cfg/x");
    expect(source.message).toContain("etcd user reader may read: ");
    expect(await stat("/cfg/x")).toEqual({ unavailable: source.message });
    expect(await rejection(read("/cfg/x", "2", 1))).toEqual(source);
    // The Source and the stat ask first whether the grants they name have changed; a read, one of many, does not.
    expect(sent().map(([method]) => method)).toEqual(["authStatus", "range", "authStatus", "range", "range"]);
  });

  test.each([
    ["the agent read-only profile", AGENT_STATEMENTS],
    ["the operations profile, which MCP opens", AGENT_METADATA],
  ])("%s is refused both actions, and nothing is sent", async (_, policy) => {
    const etcd = store();
    etcd.put("/app/cfg", "v");
    const { stat, read, sent } = await opened(etcd, policy, true);
    expect(await rejection(stat("/app/cfg"))).toEqual(new QueryError(PROFILE_REFUSED));
    expect(await rejection(read("/app/cfg", "2", 1))).toEqual(new QueryError(PROFILE_REFUSED));
    expect(sent()).toEqual([]);
  });

  test("only a key has content: another kind is refused before the record", async () => {
    const { provider, sent } = await opened(store());
    const refused = await rejection(provider.statObjectContent(["8e9e05c52164694d"], "member"));
    expect(refused).toBeInstanceOf(CallRefusalError);
    expect((refused as CallRefusalError).message).toContain("/kind");
    expect(sent()).toEqual([]);
  });
});

describe("the file's name", () => {
  test.each([
    ["/app/config.yaml", "config.yaml"],
    ["plain", "plain"],
    ["/app/dir/", "dir"],
    ["/app//", "app"],
    ["/", "/"],
    ["///", "///"],
  ])("of %j is %j: the last segment that is not empty, or the whole key", (key, name) => {
    expect(contentFileName(key)).toBe(name);
  });

  test("past 1,024 characters is cut before its extension, and never inside a surrogate pair", () => {
    expect(contentFileName(`/a/${"x".repeat(1_100)}.json`)).toBe(`${"x".repeat(1_019)}.json`);
    expect(contentFileName(`/a/${"x".repeat(1_018)}\u{1F600}${"y".repeat(90)}.json`)).toBe(`${"x".repeat(1_018)}.json`);
    expect(contentFileName("x".repeat(1_100))).toBe("x".repeat(1_024));
    // A leading dot begins a name, not an extension, and an extension as long as the bound does not fit.
    expect(contentFileName(`.${"x".repeat(1_100)}`)).toBe(`.${"x".repeat(1_023)}`);
    expect(contentFileName(`a.${"x".repeat(1_023)}`)).toBe(`a.${"x".repeat(1_022)}`);
  });
});
