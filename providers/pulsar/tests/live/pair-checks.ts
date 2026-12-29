/**
 * The checks on two brokers and the proxy before them: each broker answers for the topics it serves and names the
 * other for the rest, which the package does not follow, and through the proxy every topic is read. Its one argument is
 * a JSON file (pulsar-live.ts writes it) with the bundle's path, the release and the ports.
 */
import { readFileSync } from "node:fs";
import { adminOf } from "./admin";
import { checker, equal, loadPackage, range } from "./client";
import type { Pair } from "./stack";

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  readonly bundle: string;
  readonly version: string;
  readonly pair: Pair;
};
const { version, pair } = input;
const { open, refusal } = await loadPackage(input.bundle);
const { check, unhandled, end } = checker(`Pulsar ${version}, two brokers and a proxy,`);
const REDIRECTED =
  "The address answers with a redirect, and Studio does not follow it. Either another broker serves this topic: enter the address of the Pulsar proxy. Or the address takes TLS alone: choose an SSL mode under SSL / TLS.";
const topics = range(0, 11).map((at) => `acme/shop/t${at}-${process.versions.bun === undefined ? "node" : "bun"}`);
const read = (topic: string, more: object = {}) => ({ messages: { topic, ...more } });

const beside = adminOf(pair.proxy);
const { admin } = beside;
await admin("PUT", "tenants/acme", { allowedClusters: ["pair"] }).catch(() => undefined);
await admin("PUT", "namespaces/acme/shop", {}).catch(() => undefined);
await admin("POST", "namespaces/acme/shop/retention", { retentionTimeInMinutes: -1, retentionSizeInMB: -1 });
const brokers = [pair.one, pair.two].map((port) => adminOf(port));
for (const topic of topics) {
  // oxlint-disable-next-line no-await-in-loop -- one topic after another.
  await admin("PUT", `persistent/${topic}`);
  // The broker that serves the topic takes its messages, and the other one refuses.
  // oxlint-disable-next-line no-await-in-loop -- as above.
  const [one] = await Promise.allSettled([beside.ledgersOf(topic)]);
  if (one.status === "rejected") throw one.reason;
  // oxlint-disable-next-line no-await-in-loop -- as above.
  const stored = await Promise.any(brokers.map((broker) => broker.publish(topic, ["a", "b", "c"])));
  equal(typeof stored, "string");
}

await check("through the proxy every topic is read, and a server without a sign-in is told", async () => {
  const own = await open(pair.proxy);
  equal(await own.cautions(), ["no-sign-in-asked"]);
  for (const topic of topics) {
    for (const from of ["first", "last"]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after another.
      const { rows } = await own.run(read(topic, { from }));
      equal([topic, rows.map(({ value }) => value)], [topic, ["a", "b", "c"]]);
    }
  }
  equal((await own.overview()).metrics.find(({ id }: { id: string }) => id === "brokers").value, 2);
  await own.close();
});

await check("each broker reads the topics it serves, and names no other for the rest", async () => {
  const told = [];
  for (const port of [pair.one, pair.two]) {
    // oxlint-disable-next-line no-await-in-loop -- one broker after another.
    const own = await open(port);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    told.push(await Promise.all(topics.map((topic) => refusal(own.run(read(topic))))));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { objects } = await own.tree({ action: "list", container: ["acme", "shop"], kind: "topic" });
    equal(
      topics.filter((topic) => !objects.some(({ path }: { path: string[] }) => path.join("/") === topic)),
      [],
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await own.close();
  }
  for (const at of topics.keys()) equal([told[0]?.[at], told[1]?.[at]].toSorted(), [REDIRECTED, "answered"].toSorted());
  const served = told.map((all) => all.filter((each) => each === "answered").length);
  return `${served.join(" and ")} topics`;
});

await check("the broker's own default for the expiry of subscriptions counts where a topic has one", async () => {
  const space = `acme/expiry-${process.versions.bun === undefined ? "node" : "bun"}`;
  const topic = `${space}/t`;
  await admin("PUT", `namespaces/${space}`, {});
  await admin("POST", `namespaces/${space}/retention`, { retentionTimeInMinutes: -1, retentionSizeInMB: -1 });
  await admin("PUT", `persistent/${topic}`);
  const own = await open(pair.proxy);
  equal(await refusal(own.run(read(topic))), "answered");
  await beside.subscribe(topic, "s");
  equal((await refusal(own.run(read(topic)))).includes("by its settings the server may then delete"), true);
  // What the namespace states stands above it, also where that is none.
  await admin("POST", `namespaces/${space}/subscriptionExpirationTime`, 0);
  equal(await refusal(own.run(read(topic))), "answered");
  await own.close();
});

await check("no rejection was left", async () => equal(unhandled.map(String), []));
end();
