/** The answer to srvr: its figures, and the reason it gives for a connection closed without an answer. */
import { describe, expect, test } from "bun:test";
import { secretForms } from "../../src/server-text";
import { readState, reasonOf } from "../../src/word";
import { STATE } from "../helpers/zookeeper-server";

const read = (text: string) => readState(text, []);

test("every figure is read, and the build behind the release is left out", () => {
  expect(read(STATE)).toEqual({
    version: "3.10.0",
    mode: "standalone",
    zxid: "0x1f",
    latencyAvg: 1.1818,
    latencyMax: 11,
    received: 64,
    sent: 63,
    connections: 1,
    outstanding: 0,
    nodes: 5,
  });
  expect(read(STATE.replace("0/1.1818/11", "0/0/0"))).toMatchObject({ latencyAvg: 0, latencyMax: 0 });
  expect(read(STATE.replace("3.10.0-9d2", "3.10.0-SNAPSHOT-9d2")).version).toBe("3.10.0");
});

test("a line that is missing or of another form leaves its member out", () => {
  for (const [line, member] of [
    ["Zookeeper version: 3.10.0", "version"],
    ["Mode: standalone", "mode"],
    ["Zxid: 0x1f", "zxid"],
    ["Latency min/avg/max: 0/1.1818/11", "latencyAvg"],
    ["Received: 64", "received"],
    ["Node count: 5", "nodes"],
  ] as const) {
    expect(read(STATE.replace(line, "x"))).not.toHaveProperty(member);
  }
  expect(read(STATE.replace("Received: 64", "Received: many"))).not.toHaveProperty("received");
  expect(read(STATE.replace("Received: 64", `Received: ${"9".repeat(16)}`))).not.toHaveProperty("received");
  for (const mode of ["<b>leader</b>", "Leader", "a b", "a".repeat(33)]) {
    expect(read(STATE.replace("Mode: standalone", `Mode: ${mode}`))).not.toHaveProperty("mode");
  }
  expect(read("")).toEqual({});
});

test("a word that holds a form of the sign-in is left out", () => {
  expect(readState(STATE, secretForms(["standalone"]))).not.toHaveProperty("mode");
  expect(readState(STATE, secretForms(["3.10.0"]))).not.toHaveProperty("version");
});

test("one long line is read at once", () => {
  for (const part of ["Zookeeper version: ", "Received: 1", "Latency min/avg/max: 1/", "\n"]) {
    const started = performance.now();
    read(part.repeat(Math.ceil(16_384 / part.length)));
    expect(performance.now() - started).toBeLessThan(200);
  }
});

describe("the reason", () => {
  test.each([
    [
      "This ZooKeeper instance is not currently serving requests\n",
      "This server is up and serves no request now: it has no contact with a majority of its ensemble.",
    ],
    [
      STATE.replace("Latency", "READ-ONLY mode; serving only read-only clients\nLatency"),
      "This server has no contact with a majority of its ensemble and serves only read-only clients. Studio does not use that mode.",
    ],
    [
      STATE,
      "The server closed the connection without an answer. It may hold too many connections from this address (maxClientCnxns), or need TLS or another port.",
    ],
    [
      "",
      "The server closed the connection without an answer. It may hold too many connections from this address (maxClientCnxns), or need TLS or another port.",
    ],
    [
      "HTTP/1.1 400 Bad Request",
      "The server closed the connection without an answer. It may hold too many connections from this address (maxClientCnxns), or need TLS or another port.",
    ],
  ])("of %j", (answer, sentence) => {
    expect(reasonOf(answer)).toBe(sentence);
  });
});
