/** The read request's grammar: what is taken, and one case per rule that refuses before anything is sent. */
import { describe, expect, test } from "bun:test";
import { type DialectRowActionFunction, dialectRowActionArguments } from "@libredb/provider-sdk/calls";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { GNMI_FUNCTIONS } from "../../src/functions";
import { RequestRefusal } from "../../src/errors";
import { requestPath } from "../../src/paths";
import { parseReadRequest } from "../../src/read-request";
import { gnmiRowActionRequest, gnmiTreeRequest } from "../../src/requests";

function refusal(text: string): RequestRefusal {
  try {
    parseReadRequest(text);
  } catch (error) {
    expect(error).toBeInstanceOf(RequestRefusal);
    return error as RequestRefusal;
  }
  throw new Error("the request was taken");
}

describe("a request", () => {
  test("takes its defaults, and every field it may name", () => {
    expect(parseReadRequest('{"get":"/interfaces"}')).toMatchObject({ way: "get", type: "ALL", limit: 1000 });
    const full = parseReadRequest(
      '{"get":["/a/b[k=v]","/c"],"type":"STATE","depth":2,"origin":"openconfig","limit":5}',
    );
    expect(full).toMatchObject({ type: "STATE", depth: 2, origin: "openconfig", limit: 5 });
    expect(full.paths.map(requestPath)).toEqual(["/a/b[k=v]", "/c"]);
    expect(parseReadRequest('{"once":"/a/*[k=*]","origin":""}')).toMatchObject({ way: "once", origin: "" });
  });

  test.each([
    ["not-json", "show interfaces"],
    ["not-an-object", '["/a"]'],
    ["repeated-key", '{"get":"/a","\\u0067et":"/b"}'],
    ["unknown-field", '{"get":"/a","path":"/b"}'],
    ["too-large", `{"get":"/${"a".repeat(65_536)}"}`],
    ["no-read", '{"limit":5}'],
    ["two-reads", '{"get":"/a","once":"/a"}'],
    ["set-refused", '{"set":"/a"}'],
    ["set-refused", '{"get":"/a","update":[{"path":"/a","val":1}]}'],
    ["set-refused", '{"delete":"/a"}'],
    ["mode-refused", '{"once":"/a","mode":"STREAM"}'],
    ["mode-refused", '{"stream":"/a"}'],
    ["mode-refused", '{"poll":"/a"}'],
    ["bad-path", '{"get":"interfaces"}'],
    ["bad-path", '{"get":[]}'],
    ["bad-path", `{"get":${JSON.stringify(Array.from({ length: 17 }, () => "/a"))}}`],
    ["bad-path", '{"get":["/a",1]}'],
    ["multi-level-wildcard", '{"get":"/a/.../b"}'],
    ["root-refused", '{"get":"/"}'],
    ["root-refused", '{"get":"/*"}'],
    ["root-refused", '{"once":"/*/*"}'],
    ["withheld-path", '{"get":"/system/aaa/user[name=a]/password"}'],
    ["withheld-path", '{"get":"/a/entry[shared-secret=x]"}'],
    ["withheld-path", '{"once":"/keys/oc:secret-key/value"}'],
    ["cli-origin", '{"get":"/a","origin":"cli"}'],
    ["cli-origin", '{"get":"/a","origin":"openconfig-CLI"}'],
    ["bad-origin", '{"get":"/a","origin":"a b"}'],
    ["bad-origin", '{"get":"/a","origin":1}'],
    ["bad-type", '{"get":"/a","type":"state"}'],
    ["bad-type", '{"once":"/a","type":"STATE"}'],
    ["bad-depth", '{"get":"/a","depth":0}'],
    ["bad-depth", '{"once":"/a","depth":1}'],
    ["bad-limit", '{"get":"/a","limit":10001}'],
    ["bad-limit", '{"get":"/a","limit":null}'],
  ])("%s: %s", (rule, text) => {
    const refused = refusal(text);
    expect(refused.rule).toBe(rule);
    expect(refused.kind).toBe("refused-before-send");
    expect(refused.message).toEndWith("Nothing was sent.");
  });
});

test("the request written for an object is one the parser takes, for a node and for a folder of the Keys panel", () => {
  const node = parseReadRequest(gnmiTreeRequest(["m:interfaces"]));
  expect(node).toMatchObject({ way: "get", depth: 1, limit: 1000 });
  expect(node.paths.map(requestPath)).toEqual(["/m:interfaces"]);
  const folder = parseReadRequest(gnmiTreeRequest(["m:interfaces/interface[name=Ethernet1%2F0]/"]));
  expect(folder.paths.map(requestPath)).toEqual(["/m:interfaces/interface[name=Ethernet1/0]"]);
});

describe("the action of a row", () => {
  const write: DialectRowActionFunction = gnmiRowActionRequest;
  const written = (path: string[], id: string, kind: string) =>
    write(...dialectRowActionArguments(path, id, { kind, readOnly: true }));
  const engine = manifest.engines[0];

  test("is one of two, each named by its way, for both kinds, and the manifest names their function", () => {
    expect(engine?.objects.rowActions).toEqual([
      { id: "read", label: "Read as rows with Get", kinds: ["node", "key"] },
      { id: "once", label: "Read as rows with Subscribe ONCE", kinds: ["node", "key"] },
    ]);
    expect(engine?.objects.objectKinds.map(({ id }) => id)).toEqual(["node", "key"]);
    expect(engine?.editor.dialect.requestFunctions.rowAction).toBe("gnmiRowActionRequest");
    expect(GNMI_FUNCTIONS.gnmi.gnmiRowActionRequest).toBe(gnmiRowActionRequest);
  });

  test.each([
    ["node", "m:interfaces", "/m:interfaces"],
    ["key", "m:interfaces/interface[name=Ethernet1%2F0]/", "/m:interfaces/interface[name=Ethernet1/0]"],
    ["key", "m:top/aug:added/note", "/m:top/aug:added/note"],
  ])("writes for a %s a request the parser takes, with all that is below it", (kind, node, path) => {
    for (const [id, way] of [
      ["read", "get"],
      ["once", "once"],
    ] as const) {
      const read = parseReadRequest(written([node], id, kind) ?? "");
      expect(read).toMatchObject({ way, limit: 1000 });
      expect(read.depth).toBeUndefined();
      expect(read.paths.map(requestPath)).toEqual([path]);
    }
  });

  test("is refused for an unknown action and for a kind that has none", () => {
    expect(() => written(["m:interfaces"], "drop", "node")).toThrow("no such action");
    expect(() => written(["m:interfaces"], "read", "table")).toThrow("no such action");
    expect(() => written(["m:interfaces"], "once", "table")).toThrow("no such action");
  });
});
