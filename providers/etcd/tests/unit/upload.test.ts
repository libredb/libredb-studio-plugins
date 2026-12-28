/**
 * A file put under a key (`objects.upload`, #197), through the served record: what a look says of the key, the one
 * transaction a file is written by, what became of a write whose answer did not say so, and what is refused before
 * anything is sent. The server is the store of tests/helpers/value-store.ts.
 */
import { describe, expect, test } from "bun:test";
import { UPLOAD_PART_BYTES, type UploadExpected, type UploadRequest } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { EtcdError, type EtcdErrorCategory, type EtcdPermissionType, type EtcdTxnRequest } from "../../src/client";
import { QueryError, RefusedBeforeSendError } from "../../src/kinds";
import { putUnderKey } from "../../src/upload";
import {
  AGENT_METADATA,
  AGENT_STATEMENTS,
  EDITOR,
  READ_ONLY_CONNECTION,
  refusalOf,
  rejection,
} from "../helpers/served";
import { openedStore as opened, valueStore as store } from "../helpers/value-store";

const utf8 = (text: string) => new TextEncoder().encode(text);
const ABSENT: UploadExpected = { state: "absent" };
const at = (revision: string): UploadExpected => ({ state: "revision", revision });

/** Bytes that are no text. */
const BINARY = Uint8Array.from({ length: 515 }, (_, index) => index % 256);

const PROTECTED =
  "This write reaches the Kubernetes key prefix /registry/, so Studio refuses it: Kubernetes objects are written through the Kubernetes API, never straight into etcd.";
const UNKNOWN = "The write may have been applied: read the key again before you run the command again.";

describe("what is there", () => {
  test("a key etcd does not hold is nothing", async () => {
    const { look, sent } = await opened(store());
    expect(await look("/app/new")).toEqual({ there: null });
    expect(sent()).toEqual([["range", { key: utf8("/app/new"), limit: 1 }]]);
  });

  test("a key it holds has its size, its mod revision, and the revision its value is read at afterwards", async () => {
    const etcd = store();
    etcd.put("/app/logo", BINARY);
    etcd.put("/app/other", "x");
    const { look } = await opened(etcd);
    expect(await look("/app/logo")).toEqual({
      there: {
        size: 515,
        revision: "2",
        replaced:
          "The value that is there can be read with get --rev=3 until etcd's history is compacted past that revision.",
      },
    });
  });

  test("a key that holds a lease says that the file goes with it", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "on", "7587890123456789");
    const { look } = await opened(etcd);
    expect(await look("/app/cfg")).toMatchObject({
      there: {
        replaced:
          "The value that is there can be read with get --rev=2 until etcd's history is compacted past that revision. The key keeps its lease 001af52557674115, so etcd deletes the key when that lease ends.",
      },
    });
  });
});

describe("a file put under a key", () => {
  test("bytes that are no text are stored as they are under a key that was not there, by one transaction", async () => {
    const etcd = store();
    const { whole, sent, options } = await opened(etcd);
    expect(await whole("/app/logo", ABSENT, BINARY)).toEqual({ size: 515, notices: [] });
    expect(etcd.held("/app/logo")?.value).toEqual(BINARY);
    const key = utf8("/app/logo");
    expect(sent()).toEqual([
      ["range", { key, limit: 1 }],
      [
        "txn",
        {
          compare: [{ key, target: "mod", result: "equal", operand: "0" }],
          success: [{ op: "put", request: { key, value: BINARY, ignoreLease: false } }],
          failure: [],
        },
      ],
    ]);
    const bounded = { signal: expect.any(AbortSignal), deadline: expect.any(Number) };
    expect(options()).toEqual([bounded, bounded]);
  });

  test("a value is replaced, its lease kept, and the reader told where the old one is and that the lease holds", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "old", "7587890123456789");
    const { whole, read } = await opened(etcd);
    etcd.put("/app/other", "x");
    expect(await whole("/app/cfg", at("2"), utf8("newer"))).toEqual({
      size: 5,
      notices: [
        "The value it replaced can be read with get --rev=3 until etcd's history is compacted past that revision.",
        "The key keeps its lease 001af52557674115, so etcd deletes the key when that lease ends.",
      ],
    });
    expect(etcd.held("/app/cfg")).toMatchObject({ value: utf8("newer"), modRevision: "4", lease: "7587890123456789" });
    expect(await read("/app/cfg", "2", 3)).toEqual({ bytes: utf8("old") });
  });

  test("a replaced value whose key holds no lease says nothing of one", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "old");
    const { whole } = await opened(etcd);
    expect(await whole("/app/cfg", at("2"), utf8("new"))).toMatchObject({ notices: [expect.any(String)] });
  });

  test("bytes that are a part of a larger buffer are stored alone, under the call's own signal and deadline", async () => {
    // Called without the served record, whose round trip hands the package bytes in a buffer of their own.
    const etcd = store();
    const bounds: unknown[] = [];
    const client = {
      range: etcd.range,
      txn: (request: EtcdTxnRequest, options: unknown) => {
        bounds.push(options);
        return etcd.txn(request);
      },
    };
    const { signal } = new AbortController();
    const context = {
      readable: { kind: "all" },
      writable: { kind: "all" },
      signal,
      deadline: 1_234,
      now: () => 0,
      errors: { host: "127.0.0.1", port: 2379, runtimeReportsTlsCause: true, receiveCapBytes: 1, timeoutMs: 1 },
    } as const;
    const file = { expected: ABSENT, bytes: BINARY.subarray(3, 10) };
    expect(await putUnderKey(client, context, utf8("/app/part"), file)).toEqual({ size: 7, notices: [] });
    expect(etcd.held("/app/part")?.value).toEqual(Uint8Array.of(3, 4, 5, 6, 7, 8, 9));
    expect(bounds).toEqual([{ signal, deadline: 1_234 }]);
    expect((bounds[0] as { readonly signal: AbortSignal }).signal).toBe(signal);
  });

  test("an empty file is an empty value, and a media type, which etcd keeps nowhere, changes nothing", async () => {
    const etcd = store();
    const { whole } = await opened(etcd);
    expect(await whole("/app/empty", ABSENT, new Uint8Array(0), "text/\u0000plain")).toEqual({ size: 0, notices: [] });
    expect(etcd.held("/app/empty")?.value).toEqual(new Uint8Array(0));
  });
});

describe("a key changed after the look", () => {
  test.each<[string, UploadExpected, (etcd: ReturnType<typeof store>) => void]>([
    ["written again", at("2"), (etcd) => etcd.put("/app/cfg", "theirs")],
    ["deleted", at("2"), (etcd) => etcd.remove("/app/cfg")],
    [
      "deleted and made again",
      at("2"),
      (etcd) => {
        etcd.remove("/app/cfg");
        etcd.put("/app/cfg", "theirs");
      },
    ],
    ["there where nothing was", ABSENT, () => {}],
  ])("%s is not overwritten, and no write is sent", async (_, expected, change) => {
    const etcd = store();
    etcd.put("/app/cfg", "old");
    change(etcd);
    const before = etcd.held("/app/cfg");
    const { whole, sent } = await opened(etcd);
    expect(await whole("/app/cfg", expected, utf8("mine"))).toEqual({ changed: true });
    expect(etcd.held("/app/cfg")).toBe(before);
    expect(sent().map(([method]) => method)).toEqual(["range"]);
  });

  test("a change between the read right before the write and the write is held back by etcd's own compare", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "old");
    const txn = async (request: EtcdTxnRequest) => {
      etcd.put("/app/cfg", "theirs");
      return etcd.txn(request);
    };
    const { whole } = await opened({ ...etcd, txn });
    expect(await whole("/app/cfg", at("2"), utf8("mine"))).toEqual({ changed: true });
    expect(etcd.held("/app/cfg")?.value).toEqual(utf8("theirs"));
  });

  test("a revision no look answers is refused before anything is sent", async () => {
    const { whole, sent } = await opened(store());
    const refusals = await Promise.all(
      ["0", "-1", "02", "latest", "9223372036854775808"].map((revision) =>
        rejection(whole("/app/cfg", at(revision), utf8("x"))),
      ),
    );
    for (const refused of refusals) {
      expect(refused).toEqual(
        new RefusedBeforeSendError("The revision is not one a look at the key answered, so nothing was sent."),
      );
    }
    expect(sent()).toEqual([]);
  });
});

describe("a write etcd does not say was made", () => {
  type Then = (etcd: ReturnType<typeof store>) => void;
  /**
   * What a file put under `/app/cfg` ends as where the transaction ends with `error`, `then` run before it does. The
   * key held a value where `expected` states its revision, and was not there where it does not.
   */
  async function endingWith(error: Error, then: Then = () => {}, expected = at("2")) {
    const etcd = store();
    if (expected.state === "revision") etcd.put("/app/cfg", "old");
    const served = await opened({
      ...etcd,
      txn: async () => {
        then(etcd);
        throw error;
      },
    });
    return { answer: served.whole("/app/cfg", expected, utf8("new")), sent: served.sent };
  }

  test.each<[EtcdErrorCategory, string]>([
    ["unavailable", "14 UNAVAILABLE: read ECONNRESET"],
    ["unavailable", "etcdserver: request timed out"],
    ["deadline-exceeded", "4 DEADLINE_EXCEEDED: Deadline exceeded"],
    ["cancelled", "1 CANCELLED: Cancelled on client"],
    ["cancelled-elsewhere", "1 CANCELLED: context canceled"],
    ["unauthenticated", "etcdserver: revision of auth store is old"],
    ["invalid-argument", "3 INVALID_ARGUMENT: an answer no list names"],
    ["failed-precondition", "9 FAILED_PRECONDITION: an answer no list names"],
    ["unknown", "2 UNKNOWN: an answer no list names"],
  ])("%s may have been stored: it is answered as unconfirmed, never raised", async (category, detail) => {
    const { answer } = await endingWith(new EtcdError(category, detail));
    expect(await answer).toEqual({ unconfirmed: expect.stringContaining(UNKNOWN) });
  });

  test.each<[EtcdErrorCategory, string]>([
    ["auth-failed", "etcd refused the sign-in: the user is unknown or the password is wrong."],
    ["resource-exhausted", "Read the keys back to see the result."],
  ])("%s, whose words are its own, is unconfirmed too", async (category, words) => {
    const { answer } = await endingWith(new EtcdError(category, "etcd's own words"));
    expect(await answer).toEqual({ unconfirmed: expect.stringContaining(words) });
  });

  test.each<[EtcdErrorCategory, string]>([
    ["request-too-large", "etcdserver: request is too large"],
    ["permission-denied", "etcdserver: permission denied"],
    ["not-connected", "14 UNAVAILABLE: No connection established"],
    ["too-many-requests", "etcdserver: too many requests"],
    ["no-leader", "etcdserver: no leader"],
    ["unauthenticated", "etcdserver: invalid auth token"],
  ])("%s stored nothing: it is raised, and claims no doubt", async (category, detail) => {
    const { answer } = await endingWith(new EtcdError(category, detail));
    const refused = (await rejection(answer)) as Error;
    expect(refused).toBeInstanceOf(Error);
    expect(refused.message).not.toContain(UNKNOWN);
  });

  test("a value past the server's own request bound is refused in etcd's sentence", async () => {
    const { answer } = await endingWith(new EtcdError("request-too-large", "etcdserver: request is too large", 3));
    expect(((await rejection(answer)) as Error).message).toBe(
      "etcd refused the upload: the request is larger than etcd accepts. (etcd: request is too large)",
    );
  });

  const NOSPACE = () => new EtcdError("no-space", "etcdserver: mvcc: database space exceeded", 8);

  const BEFORE: [string, UploadExpected][] = [
    ["a value", at("2")],
    ["nothing", ABSENT],
  ];

  test.each(BEFORE)("a full database that left %s as it was stored nothing, by one more read", async (_, expected) => {
    const { answer, sent } = await endingWith(NOSPACE(), undefined, expected);
    const refused = (await rejection(answer)) as Error;
    expect(refused).toBeInstanceOf(QueryError);
    expect(refused.message).toContain("etcd's database is over its space quota.");
    expect(refused.message).toEndWith("The key is as it was before the upload, so nothing was stored.");
    expect(refused.message).not.toContain(UNKNOWN);
    expect(sent().map(([method]) => method)).toEqual(["range", "txn", "range"]);
  });

  test.each(BEFORE)("a full database that changed %s, or lets no one read it, is unconfirmed", async (_, expected) => {
    const changed = await endingWith(NOSPACE(), (etcd) => etcd.put("/app/cfg", "new"), expected);
    expect(await changed.answer).toEqual({ unconfirmed: expect.stringContaining(UNKNOWN) });
    // Written by the upload and deleted by somebody else: gone now, and not as it was.
    if (expected.state === "revision") {
      const gone = await endingWith(NOSPACE(), (etcd) => etcd.remove("/app/cfg"), expected);
      expect(await gone.answer).toEqual({ unconfirmed: expect.stringContaining(UNKNOWN) });
    }
    const unread = await endingWith(NOSPACE(), (etcd) => etcd.grant(() => false), expected);
    expect(await unread.answer).toEqual({
      unconfirmed: expect.stringContaining(
        "The read of the key that would have told whether the file was stored failed too: ",
      ),
    });
  });
});

describe("what takes no file", () => {
  /** The sentence a look answers and a write is refused with, which are one, and what was sent for the two. */
  async function refusedBoth(key: string, policy = EDITOR) {
    // An agent-mode open proves a user who may only read.
    const { look, whole, sent } = await opened(store(), policy, policy.readOnly ? "read" : undefined);
    const looked = await look(key);
    const refused = (await rejection(whole(key, ABSENT, utf8("x")))) as Error;
    expect(looked).toEqual({ refused: refused.message });
    return { refused, sent: sent() };
  }

  test.each([
    [
      "a read-only connection",
      READ_ONLY_CONNECTION,
      "This connection is read-only: turn off Read-only in its settings to write.",
    ],
    [
      "the agent read-only profile",
      AGENT_STATEMENTS,
      "This run opens the connection read-only (agent execution profile).",
    ],
    [
      "the operations profile, which MCP opens",
      AGENT_METADATA,
      "This run opens the connection read-only (agent execution profile).",
    ],
  ])("%s refuses the look and the write, with nothing sent", async (_, policy, sentence) => {
    const { refused, sent } = await refusedBoth("/app/cfg", policy);
    expect(refused).toEqual(new RefusedBeforeSendError(sentence));
    expect(sent).toEqual([]);
  });

  test("a key under a Kubernetes prefix is refused with nothing sent", async () => {
    const { refused, sent } = await refusedBoth("/registry/configmaps/default/app");
    expect(refused).toEqual(new RefusedBeforeSendError(PROTECTED));
    expect(sent).toEqual([]);
  });

  test.each(["", "\uD800"])("a name etcd cannot store, %j, is refused with nothing sent", async (key) => {
    const { refused, sent } = await refusedBoth(key);
    expect(refused).toBeInstanceOf(QueryError);
    expect(sent).toEqual([]);
  });

  test.each([
    ["an encrypted value", "k8s:enc:aescbc:v1:key1:hunter2", "Kubernetes encrypted (aescbc, key1), 30 bytes"],
    ["a protobuf envelope", "k8s\u0000hunter2", "Kubernetes protobuf, 11 bytes"],
  ])("%s under another prefix is never replaced", async (_, value, label) => {
    const etcd = store();
    etcd.put("/tenant-a/cm", value);
    const { look, whole, sent } = await opened(etcd);
    const sentence = `/tenant-a/cm holds a Kubernetes value (${label}), so Studio refuses the write: Kubernetes objects are written through the Kubernetes API, never straight into etcd.`;
    expect(await look("/tenant-a/cm")).toEqual({ refused: sentence });
    expect(await rejection(whole("/tenant-a/cm", at("2"), utf8("x")))).toEqual(new RefusedBeforeSendError(sentence));
    expect(sent().map(([method]) => method)).toEqual(["range", "range"]);
  });

  test("a sentence that names a long key stays within the contract's bound", async () => {
    const etcd = store();
    const key = `/tenant-a/${"x".repeat(5_000)}`;
    etcd.put(key, "k8s\u0000hunter2");
    const { look, provider } = await opened(etcd);
    const { refused } = (await look(key)) as { readonly refused: string };
    expect(refused).toHaveLength(4_096);
    const nested = await provider.uploadObject({ action: "look", path: ["/a", "x".repeat(5_000)], kind: "key" });
    expect((nested as { readonly refused: string }).refused).toHaveLength(4_096);
  });

  test("a key the user may read and not write is raised at the look, before the reader sends a file", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "on");
    const { look } = await opened(etcd, EDITOR, "read");
    expect(await rejection(look("/app/cfg"))).toEqual(
      new QueryError("etcd user reader may read this key but not write it"),
    );
    expect(await rejection(look("/app/new"))).toEqual(
      new QueryError("etcd user reader may read this key but not write it"),
    );
    const writer = await opened(etcd, EDITOR, "readwrite");
    expect(await writer.look("/app/cfg")).toMatchObject({ there: { size: 2 } });
  });

  test("a look reads the user's rights again, so one taken away since the open is told, and one it cannot read raised", async () => {
    const etcd = store();
    etcd.put("/app/cfg", "on");
    let right: () => EtcdPermissionType = () => "readwrite";
    const { look } = await opened(etcd, EDITOR, () => right());
    expect(await look("/app/cfg")).toMatchObject({ there: { size: 2 } });
    right = () => "read";
    expect(await rejection(look("/app/cfg"))).toEqual(
      new QueryError("etcd user reader may read this key but not write it"),
    );
    right = () => {
      throw new EtcdError("permission-denied", "etcdserver: permission denied", 7);
    };
    expect(((await rejection(look("/app/cfg"))) as Error).message).not.toContain("may read this key");
  });

  test("a key the user may not read is raised in etcd's words, by the look and by the write", async () => {
    const etcd = store();
    etcd.grant((key) => key.startsWith("/app/"));
    const { look, whole, sent } = await opened(etcd, EDITOR, "readwrite");
    const refused = (await rejection(look("/cfg/x"))) as Error;
    expect(refused.message).toContain("etcd refused the get on /cfg/x");
    expect(await rejection(whole("/cfg/x", ABSENT, utf8("x")))).toEqual(refused);
    expect(sent().some(([method]) => method === "txn")).toBe(false);
  });
});

describe("the size", () => {
  test("a key takes no more than etcd's default request bound, which is one part, so no upload in parts is begun", async () => {
    const key = manifest.engines[0].objects.objectKinds.find((kind) => kind.id === "key");
    expect(key).toMatchObject({ takesUpload: { maxBytes: 1_572_864 } });
    expect(1_572_864).toBeLessThan(UPLOAD_PART_BYTES);
    const { provider, sent } = await opened(store());
    const target = { path: ["/app/cfg"], kind: "key" };
    const requests: readonly UploadRequest[] = [
      { action: "begin", ...target, expected: ABSENT, mediaType: null, size: 1_000 },
      { action: "abort", ...target, upload: "u" },
    ];
    const refusals = await Promise.all(requests.map((request) => rejection(provider.uploadObject(request))));
    for (const refused of refusals) expect(refusalOf(refused)).toBeDefined();
    expect(sent()).toEqual([]);
  });
});
