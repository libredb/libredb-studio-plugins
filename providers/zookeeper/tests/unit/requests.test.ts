/** The closed table of requests, the bytes of each, and what each answer is read as. */
import { describe, expect, test } from "bun:test";
import { RecordReader, RecordWriter } from "../../src/records";
import {
  readAnswer,
  readGreeting,
  readReply,
  writeConnect,
  writeRequest,
  xidOf,
  type ZookeeperRequest,
  ZOOKEEPER_REQUESTS,
} from "../../src/requests";

const NOT_ONE = "The answer is not one of ZooKeeper. Check Host and Port.";
const access = [{ permissions: 31, scheme: "world", id: "anyone" }];
const node = { path: "/a", data: Buffer.from("x"), access };

/** Every request a caller can form, in each of its forms. */
const REQUESTS: readonly ZookeeperRequest[] = [
  { name: "auth", user: "u", password: "p" },
  { name: "sasl", token: Buffer.from("t") },
  { name: "ping" },
  { name: "close" },
  { name: "exists", path: "/a" },
  { name: "getData", path: "/a" },
  { name: "getAcl", path: "/a" },
  { name: "getChildren", path: "/a" },
  { name: "count", path: "/a" },
  { name: "whoami" },
  { name: "create", ...node, sequential: false },
  { name: "create", ...node, sequential: true },
  { name: "createContainer", ...node },
  { name: "createTtl", ...node, sequential: false, ttlMs: 1 },
  { name: "createTtl", ...node, sequential: true, ttlMs: 1 },
  { name: "setData", path: "/a", data: Buffer.from("x"), version: 1 },
  { name: "setAcl", path: "/a", access, version: 1 },
  { name: "delete", path: "/a", version: 1 },
];

test("the table is these requests, their numbers and which of them write", () => {
  expect(Object.entries(ZOOKEEPER_REQUESTS).map(([name, { type, writes }]) => [name, type, writes])).toEqual([
    ["connect", undefined, false],
    ["auth", 100, false],
    ["sasl", 102, false],
    ["ping", 11, false],
    ["close", -11, false],
    ["exists", 3, false],
    ["getData", 4, false],
    ["getAcl", 6, false],
    ["getChildren", 12, false],
    ["count", 104, false],
    ["whoami", 107, false],
    ["create", 15, true],
    ["createContainer", 19, true],
    ["createTtl", 21, true],
    ["setData", 5, true],
    ["setAcl", 7, true],
    ["delete", 2, true],
  ]);
  expect(Object.isFrozen(ZOOKEEPER_REQUESTS)).toBe(true);
  expect(Object.values(ZOOKEEPER_REQUESTS).every((row) => Object.isFrozen(row))).toBe(true);
});

test("a request with a number of its own goes out under it, and every other one under the next", () => {
  for (const request of REQUESTS) {
    expect(xidOf(request, 7)).toBe(request.name === "auth" ? -4 : request.name === "ping" ? -2 : 7);
  }
});

describe("the bytes of", () => {
  const path = "000000022f61";
  const list = "000000010000001f00000005776f726c6400000006616e796f6e65";
  const value = "0000000178";
  const bytes: Readonly<Record<string, string>> = {
    auth: `fffffffc00000064000000000000000664696765737400000003753a70`,
    sasl: `00000007000000660000000174`,
    ping: "fffffffe0000000b",
    close: "00000007fffffff5",
    exists: `0000000700000003${path}00`,
    getData: `0000000700000004${path}00`,
    getAcl: `0000000700000006${path}`,
    getChildren: `000000070000000c${path}00`,
    count: `0000000700000068${path}`,
    whoami: "000000070000006b",
    create: `000000070000000f${path}${value}${list}00000000`,
    "create -s": `000000070000000f${path}${value}${list}00000002`,
    createContainer: `0000000700000013${path}${value}${list}00000004`,
    createTtl: `0000000700000015${path}${value}${list}000000050000000000000001`,
    "createTtl -s": `0000000700000015${path}${value}${list}000000060000000000000001`,
    setData: `0000000700000005${path}${value}00000001`,
    setAcl: `0000000700000007${path}${list}00000001`,
    delete: `0000000700000002${path}00000001`,
  };
  test.each(
    REQUESTS.map(
      (request) => [`${request.name}${"sequential" in request && request.sequential ? " -s" : ""}`, request] as const,
    ),
  )("%s", (label, request) => {
    const frame = writeRequest(request, xidOf(request, 7));
    expect(frame.subarray(4).toString("hex")).toBe(bytes[label] as string);
    expect(frame.readInt32BE()).toBe(frame.length - 4);
  });

  test("the first frame: a new session, and no server that only reads", () => {
    expect(writeConnect(15_000).toString("hex")).toBe(
      `0000002d00000000000000000000000000003a98000000000000000000000010${"00".repeat(16)}00`,
    );
  });

  test("a node without a value and one with an empty value differ", () => {
    const of = (data: Buffer | null) =>
      new RecordReader(writeRequest({ name: "create", path: "/a", data, access, sequential: false }, 1).subarray(18));
    expect(of(null).int32()).toBe(-1);
    expect(of(Buffer.alloc(0)).int32()).toBe(0);
  });
});

test("no request sets a watch, and none makes an ephemeral node", () => {
  for (const request of REQUESTS) {
    const body = writeRequest(request, 1).subarray(4);
    if (["exists", "getData", "getChildren"].includes(request.name)) expect(body.at(-1)).toBe(0);
    if (request.name === "create" || request.name === "createContainer") {
      expect([0, 2, 4]).toContain(body.readInt32BE(body.length - 4));
    }
    if (request.name === "createTtl") expect([5, 6]).toContain(body.readInt32BE(body.length - 12));
  }
});

const STAT = Buffer.alloc(68);

describe("an answer", () => {
  test("is read as the record of its request", () => {
    const stat = expect.objectContaining({ version: 0 }) as never;
    const answer = (write: (to: RecordWriter) => RecordWriter) => write(new RecordWriter()).done();
    expect(readAnswer("exists", STAT)).toEqual(stat);
    const data = answer((to) => to.bytes(null));
    expect(readAnswer("getData", Buffer.concat([data, STAT]))).toEqual({ data: null, stat });
    const names = answer((to) => to.int32(2).text("a").text("b"));
    expect(readAnswer("getChildren", Buffer.concat([names, STAT]))).toEqual({ names: ["a", "b"], stat });
    const list = answer((to) => to.accessList(access));
    expect(readAnswer("getAcl", Buffer.concat([list, STAT]))).toEqual({ access, stat });
    expect(readAnswer("count", Buffer.from([0, 0, 0, 9]))).toBe(9);
    expect(
      readAnswer(
        "whoami",
        answer((to) => to.int32(1).text("ip").text("::1")),
      ),
    ).toEqual([{ scheme: "ip", id: "::1" }]);
    const path = answer((to) => to.text("/a1"));
    for (const name of ["create", "createContainer", "createTtl"] as const) {
      expect(readAnswer(name, Buffer.concat([path, STAT]))).toEqual({ path: "/a1", stat });
    }
    for (const name of ["setData", "setAcl"] as const) expect(readAnswer(name, STAT)).toEqual(stat);
    expect(
      readAnswer(
        "sasl",
        answer((to) => to.bytes(null)),
      ),
    ).toBeNull();
    for (const name of ["delete", "auth", "ping", "close"] as const) {
      expect(readAnswer(name, Buffer.alloc(0))).toBeUndefined();
    }
  });

  test("is refused where bytes are left behind it, or it ends early", () => {
    for (const name of ["exists", "setData", "setAcl"] as const) {
      expect(() => readAnswer(name, Buffer.concat([STAT, Buffer.alloc(1)]))).toThrow(NOT_ONE);
      expect(() => readAnswer(name, STAT.subarray(1))).toThrow(NOT_ONE);
    }
    expect(() => readAnswer("delete", Buffer.alloc(4))).toThrow(NOT_ONE);
  });

  test("tells how many values its list has", () => {
    let seen = 0;
    const names = new RecordWriter().int32(2).text("a").text("b").done();
    readAnswer("getChildren", Buffer.concat([names, STAT]), (values) => {
      seen += values;
    });
    expect(seen).toBe(2);
  });
});

describe("the greeting", () => {
  const greeting = (readOnly?: boolean) => {
    const to = new RecordWriter().int32(0).int32(9_000).int64(5).bytes(Buffer.alloc(16));
    return (readOnly === undefined ? to : to.flag(readOnly)).done();
  };

  test("is read with and without its last byte", () => {
    expect(greeting()).toHaveLength(36);
    expect(readGreeting(greeting())).toEqual({ timeoutMs: 9_000, readOnly: false });
    expect(readGreeting(greeting(false))).toEqual({ timeoutMs: 9_000, readOnly: false });
    expect(readGreeting(greeting(true))).toEqual({ timeoutMs: 9_000, readOnly: true });
  });

  test("is refused in any other form", () => {
    for (const frame of [Buffer.concat([greeting(false), Buffer.alloc(1)]), greeting().subarray(0, 30)]) {
      expect(() => readGreeting(frame)).toThrow(NOT_ONE);
    }
  });
});

test("a reply is its number, its code and its record", () => {
  const frame = new RecordWriter().int32(7).int64(1).int32(-101).int32(9).done();
  expect(readReply(frame)).toEqual({ xid: 7, code: -101, record: Buffer.from([0, 0, 0, 9]) });
});
