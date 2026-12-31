/** The commands Studio writes for a node are commands of the editor, for every name a node may have. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { readCommand } from "../../src/command";
import { ZOOKEEPER_FUNCTIONS } from "../../src/functions";

const { zookeeperNodeRequest, zookeeperRowAction } = ZOOKEEPER_FUNCTIONS.zookeeper;

test("a node and its actions", () => {
  expect(zookeeperNodeRequest(["/app/config"])).toBe("get /app/config");
  expect(["children", "read", "acl"].map((id) => zookeeperRowAction(["/app"], id))).toEqual([
    "ls --data /app",
    "get /app",
    "getAcl /app",
  ]);
  expect(() => zookeeperRowAction(["/app"], "toString")).toThrow("The Keys panel of ZooKeeper has no such action.");
});

test("a path of any name is read back as it is", () => {
  for (const name of [
    "/",
    "/a b",
    "/it's",
    '/q"q',
    "/$HOME",
    "/`x`",
    "/a;b",
    "/#a",
    "/\u00fc-\u0436",
    "/a\\b",
    "/*",
    "/-s",
    "/a|b>c",
    "/'",
    "/''",
    "/'a'b\"c\"\\'",
    '/{"a":1}',
    "/C:\\temp\\",
    "/a\\ b",
    "/ ",
    "/~",
    "/a=~b",
    "/{a,b}",
    "/-e",
  ]) {
    const texts = ["children", "read", "acl"].map((id) => zookeeperRowAction([name], id));
    for (const text of [zookeeperNodeRequest([name]), ...texts]) {
      expect(readCommand(text)).toMatchObject({ path: name });
    }
  }
});

test("each command the document writes out is one the editor takes", () => {
  const document = readFileSync(path.join(import.meta.dir, "../../docs/zookeeper.md"), "utf8");
  const commands = [...document.matchAll(/`([^`\n]+)`/g)]
    .map(([, text = ""]) => text)
    .filter((text) => / \//.test(text) && !text.includes("<"));
  expect(commands).toEqual(expect.arrayContaining(["get /", "getAcl /", "set /a '-s'", `set /a '{"a":1}'`]));
  for (const text of commands) expect(readCommand(text)).not.toHaveProperty("refusal");
});
