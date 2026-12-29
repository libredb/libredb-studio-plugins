/**
 * The live check's own checks on a standalone: the package's built bundle against the server of one release, run once
 * under Bun and once under Node.js. Its one argument is a JSON file (pulsar-live.ts writes it) with the bundle's path,
 * the server's ports, the sign-ins and the certificates. It prints one line for each check, never a secret.
 */
import { readFileSync } from "node:fs";
import { adminOf } from "./admin";
import { checker, equal, loadPackage, type Opened, pause, range, relay } from "./client";
import type { Role, Standalone } from "./stack";

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Standalone & { readonly bundle: string };
// oxlint-disable-next-line typescript/no-explicit-any -- the bundle's answers are read as JavaScript.
type Loose = any;
const { version, port, tlsPort, tokens } = input;
const { open, seen, refusal } = await loadPackage(input.bundle);
const { check, unhandled, end } = checker(`Pulsar ${version}`);
const beside = adminOf(port, tokens.admin);
/** What this run makes has names of its own, since another run goes before or after it on the same server. */
const RUN = process.versions.bun === undefined ? "node" : "bun";

const as = (role: keyof typeof tokens, more: object = {}) => ({ password: tokens[role], ...more });
const SHOP = { database: "acme", schema: "shop" };
const container = ["acme", "shop"];
const messages = (topic: string, more: object = {}) => ({ messages: { topic: `acme/shop/${topic}`, ...more } });
const subscriptions = (topic: string, more: object = {}) => ({
  subscriptions: { topic: `acme/shop/${topic}`, ...more },
});
const column = (rows: readonly Record<string, unknown>[], name: string) => rows.map((row) => row[name]);
const each = (before: string, from: number, to: number) => range(from, to).map((at) => `${before}${at}`);
const READ_ONLY = {
  policy: {
    ...{ readOnly: false, sendsStatements: true, allowExternalFileAccess: false },
    ...{ refuseWrites: true, managed: false, literalSeedFile: false },
  },
};
const MAY_DELETE =
  'by its settings the server may then delete messages, subscriptions or the topic. Nothing was read. To read it all the same, add "mayOpen": true.';

const TOPICS = ["plain", "odd", "batch", "chunked", "encrypted", "txn", "batches", "single", "orders-avro"].map(
  (topic) => `acme/shop/${topic}`,
);
const stateOf = () => Promise.all(TOPICS.map(beside.storedIn));
const before = await stateOf();
const admin = await open(port, as("admin"));

await check("each form of sign-in opens and reads", async () => {
  const verify = { tls: { mode: "verify-full", caCert: input.ca } };
  const certificate = { tls: { ...verify.tls, clientCert: input.clientCert, clientKey: input.clientKey } };
  const forms: readonly (readonly [number, object, object?])[] = [
    [port, as("admin")],
    [tlsPort, as("admin"), verify],
    [tlsPort, as("admin", { host: "localhost" }), { tls: { mode: "require" } }],
    [tlsPort, SHOP, certificate],
  ];
  for (const [at, connection, rest] of forms) {
    // oxlint-disable-next-line no-await-in-loop -- one after another.
    const own = await open(at, connection, rest);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { rows } = await own.run(messages("plain", { limit: 1, mayOpen: true }));
    equal(rows.length, 1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await own.close();
  }
  // The role of this user has no right to anything, and its sign-in is taken.
  const basic = await open(port, { user: "basic-user", password: input.basicPassword });
  equal(await basic.cautions(), ["tenants-not-listed"]);
  await basic.close();
});

await check("each wrong sign-in is refused in the package's words", async () => {
  const wrong = "The server refused the sign-in: it is missing, wrong or has expired.";
  for (const connection of [as("expired"), as("wrong"), {}, { user: "basic-user", password: "another" }]) {
    // oxlint-disable-next-line no-await-in-loop -- one after another.
    equal(await refusal(open(port, connection)), wrong);
  }
  equal((await refusal(open(tlsPort, as("admin"), { tls: { mode: "verify-system" } }))).includes("SSL / TLS"), true);
});

await check("messages by themselves are read from every start", async () => {
  const { rows, said, rowCount } = await admin.run(messages("plain"));
  equal([column(rows, "value"), said, rowCount], [range(0, 19).map((n) => `{"n":${n}}`), [], 20]);
  const { id, published, ...rest } = rows[3] ?? {};
  equal(rest, {
    ...{ key: "k3", key_encoding: "utf8", value: '{"n":3}', encoding: "utf8", size: 7, properties: { n: "3" } },
    ...{ event_time: rest.event_time, producer: "seeder", sequence: rest.sequence, state: null },
  });
  equal([Date.parse(rest.event_time), String(rest.sequence)], [1_700_000_000_003, "3"]);
  const from = async (start: unknown, more: object = {}) =>
    column((await admin.run(messages("plain", { from: start, ...more }))).rows, "value").length;
  equal(await from({ id }), 17);
  equal(await from("last", { limit: 7 }), 7);
  equal(await from("last"), 20);
  equal((await from({ time: published })) >= 17, true);
  equal(await from({ time: "2020-01-01T00:00:00Z" }), 20);
  equal(await from({ time: "2090-01-01T00:00:00Z" }), 0);
});

await check("batches are taken apart, whole and in every page", async () => {
  const all = each("b", 0, 999);
  equal(column((await admin.run(messages("batches"))).rows, "value"), all);
  for (const limit of [1, 5, 50, 999, 1_000]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    equal(column((await admin.run(messages("batches", { from: "last", limit }))).rows, "value"), all.slice(-limit));
  }
  const { rows } = await admin.run(messages("batches", { limit: 10 }));
  equal(column((await admin.run(messages("batches", { from: { id: rows[9]?.id } }))).rows, "value"), all.slice(9));
  for (const type of ["none", "lz4", "zlib", "zstd", "snappy"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const values = column((await admin.run(messages(`compressed-${type}`))).rows, "value");
    equal(values, each(`${type.toUpperCase()} ${"abc".repeat(100)} `, 0, 9));
  }
});

await check("each kind of message says what it is", async () => {
  const { rows, said } = await admin.run(messages("odd"));
  equal(column(rows, "value"), [...["ş€😀", "latin 1", "long property", "long key", "key of bytes", null, "", "/wAB"]]);
  equal(column(rows, "size"), [9, 7, 13, 8, 12, 0, 0, 3]);
  equal([rows[1]?.key, rows[1]?.properties], ["café", { café: "é" }]);
  equal([rows[2]?.properties, rows[2]?.state], [null, "properties too long to read"]);
  equal([rows[3]?.key.length, rows[3]?.state], [1_024, "key cut at 1,024 characters"]);
  equal([rows[4]?.key, rows[4]?.key_encoding, rows[7]?.encoding], ["AP8=", "base64", "base64"]);
  equal(said.length, 3);
  const big = await admin.run(messages("big"));
  equal([big.rows[0]?.value.length, big.rows[0]?.size, big.said.length], [262_144, 300_000, 1]);
  const batch = (await admin.run(messages("batch"))).rows;
  equal(column(batch, "value"), ["one", null, "", "bytes key", "event", "prop"]);
  equal(
    [batch[4]?.key, batch[4]?.properties, batch[4]?.event_time],
    ["şeker", { ad: "Çiğdem 😀" }, "2023-11-14T22:13:20.123Z"],
  );
  equal([batch[3]?.key, batch[3]?.key_encoding, batch[5]?.properties.long.length], ["AP8=", "base64", 2_000]);
  const chunked = (await admin.run(messages("chunked"))).rows;
  equal(chunked[0]?.state, `chunk 1 of ${chunked.length - 1}, 3500 bytes in all`);
  equal(chunked.at(-1)?.value, "small");
  // The oldest release cannot take apart a chunk of a compressed message, and answers for the others around it.
  const [head, tail] = ["before", "behind"];
  for (const start of ["first", "last"]) {
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    const compressed = await admin.run(messages("chunked-lz4", { from: start }));
    equal([compressed.rows[0]?.value, compressed.rows.at(-1)?.value], [head, tail]);
    const chunks = compressed.rows.slice(1, -1);
    const isRead = version !== "4.0.15";
    equal(
      chunks.map(({ state }) => state),
      range(1, 4).map((at) => (isRead ? `chunk ${at} of 4, 3500 bytes in all` : "not answered by the server")),
    );
    equal(compressed.said.length, isRead ? 0 : 1);
  }
  equal(column((await admin.run(messages("encrypted"))).rows, "state"), ["encrypted"]);
  const txn = (await admin.run(messages("txn"))).rows;
  equal(
    txn.map(({ value, state }) => [value, state]),
    [
      ...[
        ["before", null],
        ["committed", null],
        ["aborted", "transaction aborted"],
      ],
      ...[
        ["open", "transaction open"],
        ["behind", null],
      ],
    ],
  );
});

await check("a topic with partitions is read by one of them", async () => {
  const all: unknown[] = [];
  for (const partition of range(0, 2)) {
    // oxlint-disable-next-line no-await-in-loop -- one partition after another.
    const { rows } = await admin.run(messages("parts", { partition }));
    equal(new Set(column(rows, "partition")).size, 1);
    all.push(...column(rows, "value"));
  }
  equal(all.toSorted(), each("p", 0, 29).toSorted());
  equal(
    await refusal(admin.run(messages("parts"))),
    "This topic has 3 partitions. Give partition from 0 to 2. Nothing was read.",
  );
});

await check("a name of any form is listed, described, sourced and read", async () => {
  const { objects } = await admin.tree({ action: "list", container, kind: "topic" });
  const names = column(objects, "name");
  equal(
    names.filter((name) => String(name).includes("-partition-")),
    [],
  );
  const unasked: string[] = [];
  for (const name of ["a%2Fb", "with space", "şeker", "plus+sign", "q?x=1", "%20", "a&b=c#d"]) {
    equal([name, names.includes(name)], [name, true]);
    const path = [...container, name];
    // oxlint-disable-next-line no-await-in-loop -- one name after another.
    const told = await Promise.all([
      refusal(admin.tree({ action: "describe", path, kind: "topic" })),
      refusal(admin.source(path.join("/"))),
      refusal(admin.run(messages(name))),
    ]);
    equal([name, ...told], [name, "answered", "answered", "answered"]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { parts } = await admin.source(path.join("/"));
    const { unavailable } = parts.find(({ id }: { id: string }) => id === "schema");
    if (!unavailable.startsWith("This topic has no schema")) unasked.push(name);
  }
  return `${names.length} topics, no schema by the name of ${unasked.join("  ")}`;
});

await check("subscriptions are told with how far they are", async () => {
  const { rows } = await admin.run(subscriptions("plain"));
  equal(
    rows.map(({ name, durable, waiting_entries: waiting, consumers }) => [name, durable, waiting, consumers]),
    [
      ["audit/ş %2F", true, 20, 0],
      ["billing", true, 15, 0],
    ],
  );
  equal((await admin.run(subscriptions("single"))).rows, []);
});

await check("no tree, description, source, health, overview or caution opens a topic", async () => {
  const closed = [...TOPICS, ...range(0, 2).map((at) => `acme/shop/parts-partition-${at}`)];
  await beside.close(closed);
  const ledgers = () => Promise.all(closed.map(beside.ledgersOf));
  const were = await ledgers();
  // A session of its own has no listing yet.
  const own = await open(port, as("admin", SHOP));
  await own.tree({ action: "containers" });
  await own.tree({ action: "count", container });
  for (const kind of ["topic", "partitioned_topic", "scalable_topic"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after another.
    await own.tree({ action: "list", container, kind });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await own.tree({ action: "describeMany", container, kind });
  }
  for (const topic of closed) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await own.tree({ action: "describe", path: topic.split("/"), kind: "topic" });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await own.source(topic);
  }
  const parts = await own.source("acme/shop/parts", "partitioned_topic");
  equal(column(parts.parts, "id"), ["partitions", "storage", "subscriptions", "settings", "schema"]);
  await own.health();
  await own.overview();
  equal(await own.cautions(), []);
  await pause(500);
  equal(await ledgers(), were);
  // The count is one that would tell: a read opens the topic, which begins another ledger.
  await own.run(messages("text-of-none")).catch(() => undefined);
  await own.run(messages("plain", { limit: 1 }));
  equal(JSON.stringify(await beside.ledgersOf("acme/shop/plain")) === JSON.stringify(were[0]), false);
  await own.close();
});

await check("the overview and health tell what the server is", async () => {
  const overview = await admin.overview();
  equal(
    [overview.version, overview.metrics.map(({ id }: { id: string }) => id)],
    [version, ["clusters", "tenants", "brokers", "leader"]],
  );
  equal((await admin.health()).description, `Apache Pulsar ${version}`);
  const settings = (await admin.source("acme/shop/orders-avro")).parts.find(
    ({ id }: { id: string }) => id === "schema",
  );
  equal(JSON.parse(settings.text).type, "AVRO");
});

await check("what each role may do, and what it is told", async () => {
  await beside.admin("POST", "namespaces/acme/shop/permissions/consumer", ["consume"]);
  await beside.admin("POST", "namespaces/acme/shop/permissions/producer", ["produce"]);
  await beside.admin("POST", "persistent/acme/shop/plain/permissions/topical", ["consume"]);
  await pause(1_000);
  const told = async (own: Opened, more: object = {}) => {
    const answer = await own.run(messages("plain", { limit: 3, ...more })).then(
      ({ rows }) => `${rows.length} rows`,
      ({ message }: Error) => message,
    );
    return answer.includes("a tenant administrator may") ? "settings not shown" : answer;
  };
  /** Whether the source says that the broker's default could not be read, undefined where it shows no settings. */
  const defaultTold = async (own: Opened) => {
    const { parts } = await own.source("acme/shop/plain").catch(() => ({ parts: [] }));
    const settings = parts.find(({ id, text }: Loose) => id === "settings" && text !== undefined);
    return settings && JSON.parse(settings.text).reading.endsWith("could not be read.");
  };
  equal(await defaultTold(admin), false);
  const table: Record<string, unknown> = {};
  for (const role of ["tenant", "consumer", "producer", "topical", "nobody"] as const satisfies readonly Role[]) {
    // oxlint-disable-next-line no-await-in-loop -- one role after another.
    const [bare, tenant, both, readOnly] = await Promise.all([
      open(port, as(role)),
      open(port, as(role, { database: "acme" })),
      open(port, as(role, SHOP)),
      open(port, as(role, SHOP), READ_ONLY),
    ]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    table[role] = await Promise.all([
      ...[bare, tenant, both].map((own) => own.cautions()),
      told(both),
      told(both, { mayOpen: true }),
      told(readOnly),
      both.source("acme/shop/plain").then(
        ({ parts }: Loose) =>
          parts.filter((part: Loose) => part.unavailable?.startsWith("This user")).map(({ id }: Loose) => id),
        ({ message }: Error) => message,
      ),
      both.run(subscriptions("plain", { mayOpen: true })).then(
        ({ rows }) => `${rows.length} subscriptions`,
        ({ message }: Error) => message,
      ),
      defaultTold(both),
    ]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await Promise.all([bare, tenant, both, readOnly].map((own) => own.close()));
  }
  const NOT_READ = "This user may not read the messages of this topic.";
  const NOT_THIS = "This user may not read this topic.";
  equal(table, {
    tenant: [["tenants-not-listed"], [], [], "3 rows", "3 rows", "3 rows", [], "2 subscriptions", true],
    consumer: [
      ["tenants-not-listed"],
      ["namespaces-not-listed"],
      ["settings-not-read"],
      ...["settings not shown", "3 rows", "settings not shown", ["settings"], "2 subscriptions", undefined],
    ],
    producer: [
      ["tenants-not-listed"],
      ["namespaces-not-listed"],
      ["settings-not-read"],
      ...["settings not shown", NOT_READ, "settings not shown", ["settings"], "2 subscriptions", undefined],
    ],
    topical: [
      ["tenants-not-listed"],
      ["namespaces-not-listed"],
      ["topics-not-listed", "settings-not-read"],
      ...["settings not shown", "3 rows", "settings not shown", ["settings"], "2 subscriptions", undefined],
    ],
    nobody: [
      ["tenants-not-listed"],
      ["namespaces-not-listed"],
      ["topics-not-listed", "settings-not-read"],
      ...[NOT_THIS, NOT_THIS, NOT_THIS, NOT_THIS, NOT_THIS, undefined],
    ],
  });
});

await check("a topic whose settings let something go is opened by the user's word alone", async () => {
  const keep = { retentionTimeInMinutes: -1, retentionSizeInMB: -1 };
  const spaces: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    plain: {},
    stay: {
      inactiveTopicPolicies: {
        ...{ inactiveTopicDeleteMode: "delete_when_no_subscriptions", maxInactiveDurationSeconds: 5 },
        deleteWhileInactive: false,
      },
    },
    hour: { retention: { retentionTimeInMinutes: 60, retentionSizeInMB: 100 } },
    kept: { retention: keep },
    ttl: { retention: keep, messageTTL: 5 },
    expiry: { retention: keep, subscriptionExpirationTime: 1 },
    quota: {
      retention: keep,
      "backlogQuota?backlogQuotaType=destination_storage": {
        limitSize: 10,
        limitTime: -1,
        policy: "consumer_backlog_eviction",
      },
    },
  };
  for (const [space, settings] of Object.entries(spaces)) {
    // oxlint-disable-next-line no-await-in-loop -- one namespace after another.
    await beside.admin("PUT", `namespaces/acme/${space}-${RUN}`, {});
    for (const [setting, value] of Object.entries(settings)) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await beside.admin("POST", `namespaces/acme/${space}-${RUN}/${setting}`, value);
    }
  }
  const cases = (
    [
      ["plain", "none", "gone"],
      ["plain", "read", "emptied"],
      ["plain", "behind", "there"],
      ["stay", "none", "emptied"],
      ["stay", "read", "emptied"],
      ["hour", "none", "there"],
      ["hour", "read", "there"],
      ["kept", "none", "there"],
      ["kept", "read", "there"],
      ["kept", "behind", "there"],
      ["ttl", "behind", "there"],
      ["expiry", "behind", "there"],
      ["quota", "behind", "there"],
    ] as const
  ).flatMap(([space, reader, after]) =>
    (["once", "alone"] as const).map((what) => ({
      space,
      what,
      after: what === "once" ? after : "there",
      topic: `acme/${space}-${RUN}/${reader}-${what}`,
      reader,
      first: "",
    })),
  );
  await Promise.all(
    cases.map(async (one) => {
      await beside.admin("PUT", `persistent/${one.topic}`);
      if (one.reader !== "none") await beside.subscribe(one.topic, "s");
      one.first = (await beside.publish(one.topic, each("m", 0, 4))).split(":")[0] as string;
      if (one.reader === "read") await beside.admin("POST", `persistent/${one.topic}/subscription/s/skip_all`);
      // A topic without a subscription would be let go of while the others are made.
      await beside.unload(one.topic);
    }),
  );
  await pause(2_000);
  const were = await Promise.all(cases.map(({ topic }) => beside.ledgersOf(topic)));
  const answers = await Promise.all(
    cases.map(({ topic, what, space }) => {
      const request = { messages: { topic, ...(what === "once" && space !== "kept" ? { mayOpen: true } : {}) } };
      return what === "alone" && space === "kept" ? "not read" : refusal(admin.run(request));
    }),
  );
  for (const [at, { topic, what, space }] of cases.entries()) {
    const answer = answers[at] ?? "";
    // The messages may be gone before the read is answered, which is then empty.
    const expected = what === "once" ? answer === "answered" : space === "kept" || answer.endsWith(MAY_DELETE);
    equal([topic, answer, expected], [topic, answer, true]);
  }
  const alone = cases.flatMap((one, at) => (one.what === "alone" ? [{ ...one, were: were[at] }] : []));
  equal(await Promise.all(alone.map(({ topic }) => beside.ledgersOf(topic))), column(alone, "were"));

  const stateAt = async ({ topic, first }: (typeof cases)[number]): Promise<string> => {
    const ledgers = await beside.ledgersOf(topic).catch(() => undefined);
    if (ledgers !== undefined) return ledgers.includes(Number(first)) ? "there" : "emptied";
    const listed = await beside.admin("GET", `persistent/${topic.split("/").slice(0, 2).join("/")}`);
    return listed.includes(`persistent://${topic}`) ? "not answered now" : "gone";
  };
  const wanted = cases.map(({ topic, after }) => [topic, after]);
  const told = async () => Promise.all(cases.map(async (one) => [one.topic, await stateAt(one)]));
  const started = Date.now();
  await pause(20_000);
  let states = await told();
  while (JSON.stringify(states) !== JSON.stringify(wanted) && Date.now() - started < 60_000) {
    // oxlint-disable-next-line no-await-in-loop -- looks again until each topic is as it is told to become.
    await pause(2_000);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    states = await told();
  }
  equal(
    states.filter(([, state], at) => state !== wanted[at]?.[1]),
    [],
  );
});

await check("a global policy of a topic counts, which the settings that apply leave out", async () => {
  const nothing = { retentionTimeInMinutes: 0, retentionSizeInMB: 0 };
  const topic = `acme/kept-${RUN}/global`;
  await beside.admin("PUT", `persistent/${topic}`);
  await beside.publish(topic, each("m", 0, 4));
  await beside.admin("POST", `persistent/${topic}/retention?isGlobal=true`, nothing);
  await beside.close([topic]);
  const were = await beside.ledgersOf(topic);
  equal((await refusal(admin.run({ messages: { topic } }))).endsWith(MAY_DELETE), true);
  const { parts } = await admin.source(topic);
  const settings = JSON.parse(parts.find(({ id }: Loose) => id === "settings").text);
  equal([settings.reading.endsWith("a read needs mayOpen."), settings.globalPolicies], [true, { retention: nothing }]);
  await pause(1_000);
  equal(await beside.ledgersOf(topic), were);
});

await check("a name whose number is past a partition's is a topic of its own", async () => {
  const whole = `acme/kept-${RUN}/whole`;
  const topic = `${whole}-partition-${"9".repeat(20)}`;
  for (const made of [topic, whole]) {
    // oxlint-disable-next-line no-await-in-loop -- one topic after another.
    await beside.admin("PUT", `persistent/${made}`);
  }
  await beside.publish(topic, each("m", 0, 4));
  await beside.admin("POST", `persistent/${topic}/retention`, { retentionTimeInMinutes: 0, retentionSizeInMB: 0 });
  await beside.close([topic]);
  const were = await beside.ledgersOf(topic);
  equal((await refusal(admin.run({ messages: { topic } }))).endsWith(MAY_DELETE), true);
  await pause(1_000);
  equal(await beside.ledgersOf(topic), were);
});

await check("a topic of a namespace in another cluster alone is told as that", async () => {
  await beside.admin("PUT", "clusters/other", { serviceUrl: "http://other.test:8080" }).catch(() => undefined);
  await beside.admin("PUT", `tenants/far-${RUN}`, { allowedClusters: ["standalone", "other"] });
  await beside.admin("PUT", `namespaces/far-${RUN}/away`, { replication_clusters: ["standalone"] });
  await beside.admin("PUT", `persistent/far-${RUN}/away/t`);
  await beside.admin("POST", `namespaces/far-${RUN}/away/replication`, ["other"]);
  await pause(1_000);
  const { objects } = await admin.tree({ action: "list", container: [`far-${RUN}`, "away"], kind: "topic" });
  equal(column(objects, "name"), ["t"]);
  const told = "This namespace is not in the cluster of this address. Connect to a cluster it is in.";
  equal(await refusal(admin.run({ messages: { topic: `far-${RUN}/away/t` } })), told);
  equal(await refusal(admin.source(`far-${RUN}/away/t`)), told);
});

await check("a topic that is not there is not made by any request", async () => {
  const topic = `missing-${RUN}`;
  for (const request of [
    messages(topic),
    messages(topic, { mayOpen: true }),
    messages(topic, { mayOpen: true, partition: 0 }),
    messages(topic, { mayOpen: true, from: "last" }),
    messages(topic, { mayOpen: true, from: { time: "2026-12-01T00:00:00Z" } }),
    subscriptions(topic, { mayOpen: true }),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one request after another.
    equal((await refusal(admin.run(request))).startsWith("The topic does not exist"), true);
  }
  equal((await refusal(admin.source(`acme/shop/${topic}`))).startsWith("The topic does not exist"), true);
  const listed = await beside.admin("GET", "persistent/acme/shop");
  equal(
    listed.filter((name: string) => name.includes(topic)),
    [],
  );
});

await check(
  "pages miss nothing and repeat nothing beside a writer, while the topic is closed again and again",
  async () => {
    const topic = `acme/shop/written-${RUN}`;
    const { rows } = await admin.run({ messages: { topic, limit: 10 } });
    // The third message of a batch of seven, and pages of 50, so that they begin and end inside a batch.
    const request = { messages: { topic, from: { id: rows[2]?.id } } };
    const writing = new AbortController();
    let [written, closed, again] = [0, 0, 0];
    const busy = (async () => {
      for (let at = 0; !writing.signal.aborted; at += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one write after another, beside the reads.
        await beside.publish(topic, [`w${at}`]).then(
          () => (written += 1),
          () => undefined,
        );
        if (at % 10 === 9) {
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await beside.unload(topic).then(
            () => (closed += 1),
            () => undefined,
          );
        }
      }
    })();
    const read: unknown[] = [];
    const pageFrom = async (offset: number) => {
      for (let tries = 0; ; tries += 1) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- a page that failed is asked for again, as a user does.
          return (await admin.run(request, { page: { limit: 51, offset } })).rows;
        } catch (error) {
          if (tries === 20) throw error;
          again += 1;
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await pause(100);
        }
      }
    };
    for (let offset = 0; ; offset += 50) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const page = await pageFrom(offset);
      read.push(...column(page, "value").slice(0, 50));
      if (page.length <= 50) break;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(20);
    }
    writing.abort();
    await busy;
    const first = read.filter((value) => String(value).startsWith("b"));
    equal(first, each("b", 2, 999));
    equal(new Set(read).size, read.length);
    equal(closed > 1 && written > 10, true);
    return `${written} written, ${closed} times closed, ${again} pages asked for again`;
  },
);

await check(
  "a stop in each of its four orders sends nothing more and changes nothing, with 20 ms each way",
  async () => {
    const slow = await relay(port, 20);
    const own = await open(slow.port, as("admin"));
    const topic = "acme/shop/single";
    const state = await beside.storedIn(topic);
    let late = 0;
    for (const order of [["cancel"], ["abort", "cancel"], ["cancel", "abort"], ["abort"]]) {
      for (const at of range(0, 19)) {
        const stop = new AbortController();
        const ended = refusal(own.run(messages("single"), { runId: "one", signal: stop.signal }));
        // From the first request of a run to its entries, which begin after five answers.
        // oxlint-disable-next-line no-await-in-loop -- one run after another, each stopped at another moment.
        await pause(at * 15);
        const started = performance.now();
        for (const step of order) {
          if (step === "abort") stop.abort();
          // oxlint-disable-next-line no-await-in-loop -- the order is what is checked.
          else await own.cancel("one");
        }
        // oxlint-disable-next-line no-await-in-loop -- as above.
        equal([order, at, await ended], [order, at, "The run was stopped."]);
        equal(performance.now() - started < 20, true);
        // What had left before the stop has arrived at the relay by now.
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await pause(5);
        const sent = slow.requests();
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await pause(60);
        late += slow.requests() - sent;
      }
    }
    equal(late, 0);
    equal(await beside.storedIn(topic), state);
    // One that comes while the settings are asked for leaves the topic closed.
    await beside.close([topic]);
    const were = await beside.ledgersOf(topic);
    for (const at of range(1, 5)) {
      const stop = new AbortController();
      const ended = refusal(own.run(messages("single"), { signal: stop.signal }));
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      await pause(at * 15);
      stop.abort();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal(await ended, "The run was stopped.");
    }
    await pause(300);
    equal(await beside.ledgersOf(topic), were);
    await own.close();
    slow.close();
  },
);

await check("the last 1,000 messages by themselves, with 20 ms each way", async () => {
  const slow = await relay(port, 20);
  const own = await open(slow.port, as("admin"));
  const started = performance.now();
  const { rows } = await own.run(messages("single", { from: "last", limit: 1_000 }));
  const took = performance.now() - started;
  equal(column(rows, "value"), each("s", 2_000, 2_999));
  await own.close();
  slow.close();
  return `${(took / 1_000).toFixed(1)} s for the read`;
});

await admin.close();

await check("nothing on the server changed: no message, no subscription, no acknowledgement", async () => {
  equal(await stateOf(), before);
});

await check("no secret is in anything the package said, and no rejection was left", async () => {
  const text = seen.join("\n");
  const secrets = [...Object.values(tokens), input.basicPassword];
  equal(secrets.filter((secret) => text.includes(secret)).length, 0);
  equal(unhandled.map(String), []);
});

end();
