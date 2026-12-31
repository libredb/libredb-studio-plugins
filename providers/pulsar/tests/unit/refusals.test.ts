/** Each answer that is no success as the package's own sentence, which holds no word of the server's. */
import { describe, expect, test } from "bun:test";
import { reasonOf, refusalOf } from "../../src/refusals";
import type { PulsarRequest } from "../../src/requests";

const topic = { tenant: "acme", namespace: "shop", topic: "orders" };
const PARTITIONS: PulsarRequest = { name: "partitions", topic };
const TOPICS: PulsarRequest = { name: "topics", tenant: "acme", namespace: "shop" };

describe("an answer", () => {
  test.each<[number, string | undefined, PulsarRequest, string, string]>([
    [
      401,
      undefined,
      PARTITIONS,
      "authentication",
      "The server refused the sign-in: it is missing, wrong or has expired.",
    ],
    [401, "MARKER", PARTITIONS, "permission", "This user may not read this topic."],
    [403, "MARKER", TOPICS, "permission", "This user may not list the topics of the namespace."],
    [403, undefined, TOPICS, "permission", "This user may not list the topics of the namespace."],
    [404, "Topic MARKER not found", PARTITIONS, "query", "The topic does not exist."],
    [404, "Namespace does not exist", TOPICS, "query", "The namespace or its tenant does not exist."],
    [404, "Tenant does not exist", PARTITIONS, "query", "The namespace or its tenant does not exist."],
    [404, "Schema not found", { name: "schema", topic }, "query", "This topic has no schema."],
    [500, undefined, PARTITIONS, "query", "The topic does not exist, or the server cannot read it now."],
    [
      500,
      undefined,
      { name: "internal-info", topic },
      "query",
      "The topic does not exist, or the server cannot read it now.",
    ],
    [500, undefined, TOPICS, "database", "The server failed to answer the request (status 500)."],
    [500, "MARKER", PARTITIONS, "database", "The server failed to answer the request (status 500)."],
    [405, "MARKER", { name: "ledgers", topic }, "query", "This topic has partitions. Give partition."],
    [405, "MARKER", { name: "global-retention", topic }, "query", "The server gives no settings of this topic."],
    [412, "MARKER", PARTITIONS, "query", "The server does not take this name."],
    [
      412,
      "Namespace missing local cluster name in clusters list: local_cluster=MARKER ns=acme/shop clusters=[MARKER]",
      PARTITIONS,
      "query",
      "This namespace is not in the cluster of this address. Connect to a cluster it is in.",
    ],
    [412, "MARKER", { name: "retention", topic }, "query", "The server gives no settings of this topic."],
    [
      412,
      "MARKER",
      { name: "schema", topic },
      "query",
      "The server does not give the schema of a topic with such a name.",
    ],
    [502, undefined, PARTITIONS, "database", "The server or its proxy cannot answer now."],
    [503, "MARKER", PARTITIONS, "database", "The server or its proxy cannot answer now."],
    [418, "MARKER", PARTITIONS, "database", "The server failed to answer the request (status 418)."],
  ])("%p with the reason %p", (status, reason, request, kind, message) => {
    expect(refusalOf({ status, reason }, request)).toMatchObject({ kind, message });
  });

  test("of a page for an address the server does not have", () => {
    expect(
      refusalOf({ status: 404, reason: undefined }, { name: "scalable", tenant: "a", namespace: "b" }),
    ).toMatchObject({
      kind: "connection",
      missing: "route",
    });
  });
});

test("the reason is read where the body is JSON with one", () => {
  expect(reasonOf(Buffer.from('{"reason":"why"}'))).toBe("why");
  for (const body of ["", "<html>", "{", '{"reason":7}', "[]", `{"a":${"[".repeat(100)}`]) {
    expect(reasonOf(Buffer.from(body))).toBeUndefined();
  }
});
