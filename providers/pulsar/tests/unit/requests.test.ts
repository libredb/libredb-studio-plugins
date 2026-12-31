/** The closed table: each request by its exact method and address, and which of them open a topic. */
import { expect, test } from "bun:test";
import { PULSAR_READ_REQUESTS, type PulsarRequest, type RequestName, targetOf } from "../../src/requests";

const topic = { tenant: "acme", namespace: "shop", topic: "a%2Fb ş" };
const space = { tenant: "acme", namespace: "shop" };
const T = "persistent/acme/shop/a%252Fb%20%C5%9F";
const large = BigInt("9223372036854775807");

const EVERY: readonly (readonly [PulsarRequest, string])[] = [
  [{ name: "ready" }, "GET brokers/ready"],
  [{ name: "version" }, "GET brokers/version"],
  [{ name: "clusters" }, "GET clusters"],
  [{ name: "brokers" }, "GET brokers"],
  [{ name: "leader" }, "GET brokers/leaderBroker"],
  [{ name: "tenants" }, "GET tenants"],
  [{ name: "namespaces", tenant: "ac:me" }, "GET namespaces/ac%3Ame"],
  [{ name: "topics", ...space }, "GET persistent/acme/shop"],
  [{ name: "partitioned", ...space }, "GET persistent/acme/shop/partitioned"],
  [{ name: "scalable", ...space }, "GET scalable/acme/shop"],
  [{ name: "partitions", topic }, `GET ${T}/partitions`],
  [{ name: "internal-info", topic }, `GET ${T}/internal-info`],
  [{ name: "retention", topic }, `GET ${T}/retention?applied=true`],
  [{ name: "time-to-live", topic }, `GET ${T}/messageTTL?applied=true`],
  [{ name: "backlog-quota", topic }, `GET ${T}/backlogQuotaMap?applied=true`],
  [{ name: "inactive", topic }, `GET ${T}/inactiveTopicPolicies?applied=true`],
  [{ name: "global-retention", topic }, `GET ${T}/retention?isGlobal=true`],
  [{ name: "global-time-to-live", topic }, `GET ${T}/messageTTL?isGlobal=true`],
  [{ name: "global-backlog-quota", topic }, `GET ${T}/backlogQuotaMap?isGlobal=true`],
  [{ name: "global-inactive", topic }, `GET ${T}/inactiveTopicPolicies?isGlobal=true`],
  [{ name: "subscription-expiry", ...space }, "GET namespaces/acme/shop/subscriptionExpirationTime"],
  [{ name: "broker-settings" }, "GET brokers/configuration/runtime"],
  [{ name: "schema", topic }, "GET schemas/acme/shop/a%252Fb%20%C5%9F/schema"],
  [{ name: "ledgers", topic }, `GET ${T}/internalStats`],
  [{ name: "stats", topic }, `GET ${T}/stats?getPreciseBacklog=false&subscriptionBacklogSize=false`],
  [{ name: "at-time", topic, ms: 1_700_000_000_123 }, `GET ${T}/messageid/1700000000123`],
  [{ name: "entry", topic, ledger: large, entry: large }, `GET ${T}/ledger/${large}/entry/${large}`],
  [{ name: "entry-head", topic, ledger: large, entry: large }, `HEAD ${T}/ledger/${large}/entry/${large}`],
];

test("the table holds these requests and no other", () => {
  expect(EVERY.map(([{ name }]) => name).toSorted()).toEqual(
    (Object.keys(PULSAR_READ_REQUESTS) as RequestName[]).toSorted(),
  );
  for (const [request, written] of EVERY) {
    const { method, path, query } = targetOf(request);
    expect(`${method} ${path}${query === "" ? "" : `?${query}`}`).toBe(written.replace(" ", " /admin/v2/"));
  }
});

test("these open the topic they are asked for", () => {
  const opening = Object.entries(PULSAR_READ_REQUESTS).filter(([, request]) => "opens" in request);
  expect(opening.map(([name]) => name)).toEqual(["ledgers", "stats", "at-time", "entry", "entry-head"]);
});

test("a name that would be another path is refused right before it is written", () => {
  const refused = "The server cannot be asked for this name over the admin API. Nothing was sent.";
  for (const request of [
    { name: "namespaces", tenant: ".." },
    { name: "topics", tenant: "acme", namespace: "a/b" },
    { name: "partitions", topic: { ...topic, topic: "a/b" } },
    { name: "partitions", topic: { ...topic, tenant: "." } },
  ] as PulsarRequest[]) {
    expect(() => targetOf(request)).toThrow(refused);
  }
});
