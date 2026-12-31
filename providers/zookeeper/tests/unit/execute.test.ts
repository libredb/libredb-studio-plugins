/** Each command of the editor as the requests it sends and the rows it answers. */
import { describe, expect, test } from "bun:test";
import { type Entry, Nodes } from "../helpers/nodes";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";
import type { Script } from "../helpers/zookeeper-server";

const DATE = "2026-12-23T04:26:40.123Z";
const HASH = `${"A".repeat(27)}=`;

const run = async (statement: string, nodes = new Nodes().plant("/a", { data: "one" }), script: Script = {}) => {
  const open = await session({ nodes, ...script });
  return { ...(await open.run(statement)), asked: open.asked(), nodes, server: open.server };
};

describe("a read", () => {
  test("get is one row with the value and its figures", async () => {
    const { rows, asked, notices, rowCount } = await run("get /a");
    expect(rows).toEqual([
      {
        path: "/a",
        value: "one",
        encoding: "utf8",
        dataLength: 3,
        version: 0,
        numChildren: 0,
        mtime: DATE,
        ctime: DATE,
        ephemeralOwner: null,
      },
    ]);
    expect([asked, notices, rowCount]).toEqual([["getData"], [], 1]);
  });

  test("get says where it cut the value", async () => {
    const { notices, rows } = await run("get /a", new Nodes().plant("/a", { data: "x".repeat(262_145) }));
    expect(notices).toEqual(["Values were cut at 256 KiB; dataLength is the whole."]);
    expect(rows[0]?.dataLength).toBe(262_145);
  });

  test("stat is every figure of the node", async () => {
    const { rows, asked } = await run("stat /");
    expect(rows).toEqual([
      {
        path: "/",
        czxid: "0x1",
        mzxid: "0x1",
        pzxid: "0x1",
        ctime: null,
        mtime: null,
        version: 0,
        cversion: 0,
        aversion: 0,
        ephemeralOwner: null,
        dataLength: 0,
        numChildren: 2,
      },
    ]);
    expect(asked).toEqual(["exists"]);
  });

  test("getAcl names the entries, and no hash", async () => {
    const access: readonly Entry[] = [
      [31, "digest", `ann:${HASH}`],
      [1, "ip", "10.0.0.0/8"],
      [1, "world", "anyone"],
    ];
    const { rows, notices, asked } = await run("getAcl /a", new Nodes().plant("/a", { access }));
    expect(rows).toEqual([
      { scheme: "digest", id: "ann", permissions: "cdrwa" },
      { scheme: "ip", id: "10.0.0.0/8", permissions: "r" },
      { scheme: "world", id: "anyone", permissions: "r" },
    ]);
    expect([notices, asked]).toEqual([["The hashes of the passwords are not shown."], ["getAcl"]]);
    expect((await run("getAcl /a")).notices).toEqual([]);
  });

  test("getAllChildrenNumber and whoami", async () => {
    expect(await run("getAllChildrenNumber /")).toMatchObject({
      rows: [{ path: "/", descendants: 2 }],
      asked: ["count"],
    });
    expect(await run("whoami")).toMatchObject({ rows: [{ scheme: "ip", id: "127.0.0.1" }], asked: ["whoami"] });
  });
});

describe("a write", () => {
  const OPEN_TO_ALL =
    "Everyone who reaches the server can read, change and delete this node: no access list was given.";

  test("create sends the node once, and says that it is open to everybody where no list was given", async () => {
    const { rows, notices, asked, nodes, server } = await run("create /new x");
    expect(rows).toEqual([{ path: "/new", czxid: "0x4", version: 0 }]);
    expect([notices, asked]).toEqual([[OPEN_TO_ALL], ["create"]]);
    expect(String(nodes.nodes.get("/new")?.data)).toBe("x");
    expect(server.requests.at(-1)).toMatchObject({ flags: 0, access: [[31, "world", "anyone"]] });
  });

  test("create with a list says nothing", async () => {
    const { notices, server } = await run("create /new x ip:127.0.0.1:cdrwa");
    expect(notices).toEqual([]);
    expect(server.requests.at(-1)?.access).toEqual([[31, "ip", "127.0.0.1"]]);
  });

  test.each([
    ["create -s /q-", { name: "create", flags: 2 }, "/q-0000000000"],
    ["create -c /q", { name: "createContainer", flags: 4 }, "/q"],
    ["create -t 1000 /q", { name: "createTtl", flags: 5, ttl: BigInt(1_000) }, "/q"],
    ["create -s -t 1099511627775 /q", { name: "createTtl", flags: 6, ttl: BigInt(1_099_511_627_775) }, "/q0000000000"],
  ])("%s", async (statement, sent, path) => {
    const { rows, server } = await run(statement);
    expect(rows[0]?.path).toBe(path);
    expect(server.requests.at(-1)).toMatchObject({ ...sent, data: null });
  });

  test("set, setAcl and delete change the one node", async () => {
    const set = await run("set -v 0 /a two");
    expect(set).toMatchObject({ rows: [{ path: "/a", mzxid: "0x4", version: 1, dataLength: 3 }], notices: [] });
    expect([set.asked, String(set.nodes.nodes.get("/a")?.data)]).toEqual([["setData"], "two"]);
    const access = await run("setAcl /a world:anyone:r");
    expect(access).toMatchObject({ rows: [{ path: "/a", aversion: 1 }], asked: ["setAcl"] });
    const gone = await run("delete /a");
    expect(gone).toMatchObject({ rows: [{ path: "/a", deleted: true }], asked: ["delete"] });
    expect(gone.nodes.nodes.has("/a")).toBe(false);
  });

  test("that the server refuses is told in words", async () => {
    const nodes = () => new Nodes().plant("/a", { data: "one" }).plant("/a/b");
    for (const [statement, message] of [
      ["set -v 7 /a x", "The node /a has another version than 7. Read it again. Nothing was changed."],
      ["delete /a", "The node /a has children. Delete them first."],
      ["create /a", "The node /a exists already."],
      ["create /x/y", "The parent of /x/y does not exist."],
      [
        "create /x '' auth::cdrwa",
        "The server refused the access list: an entry is wrong, or auth is used without a sign-in.",
      ],
      ["delete /zookeeper", "The server refused the arguments. The root and /zookeeper cannot be deleted."],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one server after another.
      expect(await refusalOf(run(statement as string, nodes()))).toEqual({ kind: "query", message });
    }
  });

  test("is not repeated by a later page", async () => {
    const open = await session();
    await open.run("create -s /q", { limit: 1, offset: 0 });
    expect((await open.run("create -s /q", { limit: 1, offset: 1 })).rows).toEqual([]);
    expect((await refusalOf(open.run("create -s /p", { limit: 1, offset: 1 }))).kind).toBe("offset-unsupported");
    expect(open.asked()).toEqual(["create"]);
  });
});
