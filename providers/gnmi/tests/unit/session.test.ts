/** The open, the health, the cautions, the tree and the Source tab, each over a target of this process. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CAPABILITIES,
  elems,
  jsonIetf,
  type OnceMessage,
  type Script,
  startTarget,
  Status,
  stopTargets,
  SYNC,
  type Update,
} from "../helpers/fake-target";
import { callContext, impl, openContext, openOn, refusalOf, rejection } from "../helpers/served";

afterEach(stopTargets);

const caps = (fields: object) => () => ({ ...CAPABILITIES, ...fields });
const refusedOpen = async (script: Script, fields = {}) =>
  refusalOf(await rejection(openOn((await startTarget(script)).port, fields)));

describe("the open", () => {
  test("proves the credential with one read of the root and states the version and the user", async () => {
    const { port, received } = await startTarget({});
    const context = openContext({ host: "127.0.0.1", port, user: "reader", password: "pw", pathOrigin: "openconfig" });
    const opened = await impl.open(context);
    expect(opened).toMatchObject({ serverVersion: "0.10.0", engineUser: "reader" });
    expect(received.map(({ call }) => call)).toEqual(["Capabilities", "Subscribe"]);
    expect(received[1]?.request.subscribe).toMatchObject({ updates_only: true, mode: "ONCE" });
    expect(received[1]?.request.subscribe.subscription[0].path.origin).toBe("openconfig");
    expect(opened.handle.credential).toBe("accepted");
    await impl.close(opened.handle, callContext());
  });

  test("goes on without Capabilities, and with a target that refuses the check's form", async () => {
    for (const code of [3, 5, 12]) {
      const { port } = await startTarget({ capabilities: () => new Status(12), once: () => [new Status(code)] });
      const handle = await openOn(port);
      expect(handle).toMatchObject({ credential: "not proved", encoding: "JSON_IETF" });
      expect(handle.served).toBeUndefined();
    }
  });

  test.each([
    [["PROTO", "JSON", "JSON_IETF"], "JSON_IETF"],
    [["PROTO", "JSON"], "JSON"],
    [["ASCII", "PROTO"], "PROTO"],
  ])("of a target that offers %j reads in %s", async (offered, encoding) => {
    const { port, received } = await startTarget({ capabilities: caps({ supported_encodings: offered }) });
    expect((await openOn(port)).encoding).toBe(encoding as "JSON");
    expect(received[1]?.request.subscribe.encoding).toBe(encoding);
  });

  test("names the encodings of a target it cannot read", async () => {
    const refused = await refusedOpen({ capabilities: caps({ supported_encodings: ["ASCII", "BYTES"] }) });
    expect(refused).toMatchObject({ kind: "connection" });
    expect(refused.message).toContain("offers BYTES, ASCII");
    expect((await refusedOpen({ capabilities: caps({ supported_encodings: [] }) })).message).toContain("offers none");
  });

  test.each([
    [16, "authentication", "refused the user name or the password"],
    [7, "authentication", "refused this account"],
    [14, "connection", "cannot serve gNMI now"],
    [13, "query", "INTERNAL"],
    [8, "query", "a limit of its own"],
  ])("fails when the check answers %i, though Capabilities answered", async (code, kind, words) => {
    const refused = await refusedOpen({ once: () => [new Status(code)] });
    expect(refused.kind).toBe(kind);
    expect(refused.message).toContain(words);
  });

  test("writes out the marks of a version and cuts a long one", async () => {
    const version = async (gNMI_version: string) => {
      const { port } = await startTarget({ capabilities: caps({ gNMI_version }) });
      return (await impl.open(openContext({ host: "127.0.0.1", port }))).serverVersion;
    };
    expect(await version("0.8\u202e\u0007")).toBe("0.8\\u{202e}\\u{7}");
    expect(await version("9".repeat(65_536))).toBe(`${"9".repeat(128)}...`);
    expect(await version("9".repeat(65_537))).toBe(
      "(the server's text was left out because it is longer than 65,536 characters)",
    );
  });

  test("an error in gNMI's first form is no answer to the check", async () => {
    const old = { error: { code: 16, message: "unauthenticated" } } as unknown as typeof SYNC;
    expect((await refusedOpen({ once: () => [old] })).message).toContain("replaced with the gRPC status");
  });

  test("takes a tree too large to read as the check's answer, since only an accepted credential gets one", async () => {
    const tree: Update = { path: elems("a"), val: { string_val: "y".repeat(17 * 1024 * 1024) } };
    const { port } = await startTarget({ once: () => [{ update: { update: [tree] } }] });
    expect((await openOn(port)).credential).toBe("accepted");
  });

  test("fails on any other failure of Capabilities, and never quotes an echoed password", async () => {
    const refused = await refusedOpen({ capabilities: () => new Status(14, "no user reader:s3cret-Pass") });
    expect(refused.kind).toBe("connection");
    expect(refused.message).not.toContain("s3cret");
    expect(refused.message).toContain("withheld");
  });
});

describe("Test Connection", () => {
  const cautions = async (script: Script, fields = {}) => {
    const target = await startTarget(script);
    const handle = await openOn(target.port, fields);
    expect(target.received.filter(({ metadata }) => metadata["username"] === undefined)).toHaveLength(
      "user" in fields ? 2 : 0,
    );
    const answer = await impl.testConnection!.check!(handle, callContext());
    return { ids: answer.cautions.map(({ id }) => id), target };
  };

  test("asks once more without the credential, and warns when that is answered too", async () => {
    const { ids, target } = await cautions({});
    expect(ids).toEqual(["credential-not-required"]);
    expect(target.received).toHaveLength(3);
    expect(target.received[2]?.metadata).toEqual({});
  });

  test("is quiet when the target asks for the credential", async () => {
    const guarded: Script = { once: ({ metadata }) => [metadata["username"] === "reader" ? SYNC : new Status(16)] };
    expect((await cautions(guarded)).ids).toEqual([]);
  });

  test("says so when the target does not tell, or refused the form that proves a credential", async () => {
    const unsure: Script = { once: ({ metadata }) => [metadata["username"] === "reader" ? SYNC : new Status(14)] };
    expect((await cautions(unsure)).ids).toEqual(["credential-question-open"]);
    const { ids, target } = await cautions({ once: () => [new Status(12)] });
    expect(ids).toEqual(["credential-not-proved"]);
    expect(target.received).toHaveLength(2);
  });

  test("asks nothing on a connection without a user", async () => {
    const { ids, target } = await cautions({}, { user: "", password: "" });
    expect(ids).toEqual([]);
    expect(target.received).toHaveLength(2);
  });

  test("warns of plaintext that only the consent allowed, and of a certificate nobody checks", async () => {
    const { port } = await startTarget({});
    const handle = await openOn(port, { user: "", password: "" });
    const over = async (options: object) => {
      const session = { ...handle, options: { ...handle.options, ...options } };
      return (await impl.testConnection!.check!(session, callContext())).cautions.map(({ id }) => id);
    };
    expect(await over({ plaintextByConsent: true })).toEqual(["plaintext"]);
    expect(await over({ tls: { verify: false } })).toEqual(["unverified-tls"]);
    expect(await over({ tls: { verify: true } })).toEqual([]);
  });
});

describe("health and overview", () => {
  test("health sends the check again and says what it proved now", async () => {
    let code = 0;
    const { port, received } = await startTarget({ once: () => [code === 0 ? SYNC : new Status(code)] });
    const handle = await openOn(port);
    const answer = await impl.health(handle, callContext());
    expect(answer).toMatchObject({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      description: "The target answered a read of its root.",
    });
    expect(received).toHaveLength(3);
    code = 12;
    expect((await impl.health(handle, callContext())).description).toContain("refused the form");
    code = 16;
    expect(refusalOf(await rejection(impl.health(handle, callContext()))).kind).toBe("authentication");
  });

  test("the overview states what Capabilities said, or that it was not served", async () => {
    const overview = async (script: Script, fields = {}) => {
      const handle = await openOn((await startTarget(script)).port, fields);
      const answer = await impl.monitoring!.panel!(handle, { panel: "overview" }, callContext());
      if (!("overview" in answer)) throw new Error("no overview");
      return answer.overview;
    };
    const served = await overview({}, { pathOrigin: "openconfig" });
    expect(served.version).toBe("0.10.0");
    expect(served.metrics?.map(({ value }) => value).slice(1)).toEqual([
      "JSON_IETF",
      "JSON, JSON_IETF",
      1,
      "openconfig",
    ]);
    const silent = await overview({ capabilities: () => new Status(12) });
    expect(silent.version).toBe("Not served");
    expect(silent.metrics?.map(({ value }) => value).slice(1)).toEqual([
      "JSON_IETF",
      "Not served",
      "Not served",
      "None",
    ]);
  });
});

describe("the tree", () => {
  const top: Update[] = [
    { path: elems("b:system"), val: jsonIetf({}) },
    { path: elems("a:interfaces"), val: jsonIetf({}) },
  ];
  const tree = async (script: Script) => {
    const handle = await openOn((await startTarget(script)).port);
    return (request: Parameters<NonNullable<NonNullable<typeof impl.objects>["tree"]>>[1]) =>
      impl.objects!.tree!(handle, request, callContext());
  };

  test("lists, counts and describes the top level", async () => {
    const ask = await tree({ get: () => [{ update: top }] });
    expect(await ask({ action: "containers" })).toEqual({ containers: [] });
    expect(await ask({ action: "count", container: [] })).toEqual({ counts: { node: { count: 2 } } });
    expect(await ask({ action: "list", container: [], kind: "node" })).toEqual({
      objects: ["a:interfaces", "b:system"].map((name) => ({ path: [name], name, kind: "node" })),
    });
    expect(await ask({ action: "describe", path: ["a:interfaces"], kind: "node" })).toMatchObject({
      detail: { path: ["a:interfaces"], columns: [], foreignKeys: [] },
    });
    expect(await ask({ action: "describeMany", container: [], kind: "node", limit: 1 })).toMatchObject({
      details: [{ path: ["a:interfaces"] }],
      truncated: { limit: 1 },
    });
    expect(await ask({ action: "describeMany", container: [], kind: "node" })).not.toHaveProperty("truncated");
    expect(refusalOf(await rejection(ask({ action: "list", container: [], kind: "key" }))).message).toContain(
      "Keys panel",
    );
  });

  test("a count that is empty, cut or refused is no plain number", async () => {
    const count = async (script: Script) => {
      const answer = await (await tree(script))({ action: "count", container: [] });
      return "counts" in answer ? answer.counts["node"] : undefined;
    };
    expect(await count({ get: () => [] })).toEqual({ unavailable: expect.stringContaining("may be hidden") });
    expect(await count({ get: () => new Status(7) })).toEqual({ unavailable: expect.stringContaining("may not read") });
    const broken: Script = {
      once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [{ update: { update: top } }]),
    };
    expect(await count(broken)).toMatchObject({ count: 2, sampledFrom: expect.any(String) });
    const lost = await tree({ get: () => new Status(16) });
    expect(refusalOf(await rejection(lost({ action: "count", container: [] }))).kind).toBe("authentication");
  });
});

describe("the Source tab", () => {
  const source = async (script: Script, ...keys: string[]) => {
    const target = await startTarget(script);
    const handle = await openOn(target.port);
    const parts = [];
    for (const key of keys) {
      // oxlint-disable-next-line no-await-in-loop -- one document after another on one session.
      const document = await impl.objects!.source!(handle, { path: [key], kind: "key" }, callContext());
      parts.push(document.parts[0] as unknown as Record<string, unknown>);
    }
    return { parts, target };
  };

  test("shows the node's own value, one level deep, and not another entry's", async () => {
    const { parts, target } = await source(
      {
        get: () => [
          {
            update: [
              { path: elems("m:top", ["item", { name: "*" }]), val: jsonIetf('{"n":18446744073709551615}') },
              { path: elems("m:top", ["item", { name: "a" }]), val: jsonIetf({ n: 1 }) },
            ],
          },
        ],
      },
      "m:top/item[name=*]/",
    );
    expect(parts[0]).toMatchObject({ text: '{\n  "n": 18446744073709551615\n}', language: "json", form: "complete" });
    expect(parts[0]).not.toHaveProperty("truncated");
    expect(target.received[2]?.request.extension[0].depth.level).toBe(1);
  });

  test.each([
    ["UNIMPLEMENTED", 12],
    ["INVALID_ARGUMENT", 3],
    ["NOT_FOUND", 5],
  ])("follows %s to the leaves by Subscribe ONCE, as a level does", async (_name, code) => {
    const leaf: Update = { path: elems("top", "x"), val: { string_val: "v" } };
    const { parts } = await source(
      {
        get: () => new Status(code),
        once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [{ update: { update: [leaf] } }, SYNC]),
      },
      "top/",
    );
    expect(JSON.parse(parts[0]?.["text"] as string)).toEqual([{ path: "/top/x", value: "v" }]);
  });

  test("says both that the answer was cut and that its text was", async () => {
    // Sixty levels of indentation make 140,000 numbers more than 16 MiB of text.
    const nested = `${"[".repeat(60)}${"1,".repeat(140_000)}1${"]".repeat(60)}`;
    const more = `[${"1,".repeat(1_000_000)}1]`;
    const one = (text: string): OnceMessage => ({ update: { update: [{ path: elems("top"), val: jsonIetf(text) }] } });
    const { parts } = await source(
      { once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [one(nested), one(more), SYNC]) },
      "top/",
    );
    expect(parts[0]?.["text"]).toHaveLength(16 * 1024 * 1024);
    expect(parts[0]?.["truncated"]).toEqual({
      limit: 16 * 1024 * 1024,
      reason: "The answer was cut at 1,000,000 fields and values. The text was cut at 16 MiB of characters.",
    });
  });

  test("of a folder that Get answers leaf by leaf is those leaves", async () => {
    const leaf = (...names: string[]): Update => ({ path: elems("top", ...names), val: { string_val: names.join() } });
    const { parts } = await source(
      {
        capabilities: caps({ supported_encodings: ["PROTO"] }),
        get: () => [{ update: [leaf("b", "c"), leaf("a"), { path: elems("other"), val: { string_val: "x" } }] }],
      },
      "top/",
    );
    expect(JSON.parse(parts[0]?.["text"] as string)).toEqual([
      { path: "/top/a", value: "a" },
      { path: "/top/b/c", value: "b,c" },
    ]);
  });

  test("says that the answer was cut where nothing of it belongs to the node", async () => {
    const other: Update = { path: elems("other"), val: { string_val: "x" } };
    const once = (updates: Update[], ...end: (typeof SYNC)[]) =>
      source(
        {
          once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [{ update: { update: updates } }, ...end]),
        },
        "top/",
      );
    const reasonOf = ({ parts }: Awaited<ReturnType<typeof once>>) => parts[0]?.["unavailable"];
    expect(reasonOf(await once([other], SYNC))).toStartWith("The target answered nothing here.");
    expect(reasonOf(await once([other]))).toBe("The target ended its answer without saying it was complete.");
    expect(
      reasonOf(
        await once(
          Array.from({ length: 50_001 }, () => other),
          SYNC,
        ),
      ),
    ).toBe("The answer was cut at 50,000 updates.");
  });

  test("shows the entries of a list without keys as an array", async () => {
    const entry = (n: number): Update => ({ path: elems("log"), val: jsonIetf({ n }) });
    const { parts } = await source({ get: () => [{ update: [entry(1), entry(2)] }] }, "log/");
    expect(JSON.parse(parts[0]?.["text"] as string)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  test("of a target without Get is its leaves, and Get is not asked again", async () => {
    const leaf: Update = { path: elems("top", "x"), val: { string_val: "v" } };
    const { parts, target } = await source(
      { once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [{ update: { update: [leaf] } }, SYNC]) },
      "top/",
      "top/x",
    );
    expect(JSON.parse(parts[0]?.["text"] as string)).toEqual([{ path: "/top/x", value: "v" }]);
    expect(parts[1]?.["text"]).toBe('"v"');
    expect(target.received.slice(2).map(({ call }) => call)).toEqual(["Get", "Subscribe", "Subscribe"]);
  });

  test("of key material is refused by its name without a read, and says how much of a value was withheld", async () => {
    const { parts, target } = await source(
      { get: () => [{ update: [{ path: elems("aaa"), val: jsonIetf({ secret: "leak", ok: 1 }) }] }] },
      "aaa/secret-key",
      "aaa",
    );
    expect(parts[0]).toMatchObject({ unavailable: expect.stringContaining("key material"), statement: true });
    expect(parts[1]).toMatchObject({ label: "Value (1 withheld)", text: '{\n  "ok": 1\n}' });
    expect(target.received).toHaveLength(3);
  });

  test("with nothing to show says why, and with a broken answer says so", async () => {
    expect((await source({ get: () => [] }, "a")).parts[0]?.["unavailable"]).toContain("may be hidden");
    const broken = { path: elems("a"), val: { string_val: "v" } };
    const { parts } = await source(
      { once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : [{ update: { update: [broken] } }]) },
      "a",
    );
    expect(parts[0]).toMatchObject({
      truncated: { reason: expect.stringContaining("without saying it was complete") },
    });
  });

  test("addresses a node by one path, and a failed read is raised", async () => {
    const gone = () => new Status(5, "gone");
    const script: Script = {
      get: gone,
      once: ({ request }) => [request.subscribe.updates_only ? SYNC : gone()],
    };
    const handle = await openOn((await startTarget(script)).port);
    const read = (path: string[]) => rejection(impl.objects!.source!(handle, { path, kind: "node" }, callContext()));
    expect(refusalOf(await read(["a", "b"])).kind).toBe("refused-before-send");
    expect(refusalOf(await read(["a"])).message).toBe("The target has nothing at /a. The target says: gone");
  });
});
