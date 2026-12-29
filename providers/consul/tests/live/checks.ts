/** The live check's own checks against the servers of one release (stack.ts), over the data that seed.ts planted. */
import { type Agent, agentAt } from "./agent";
import { check, close, context, equal, finish, impl, type Loose, open, pause, readInput, refusal } from "./harness";
import { relay, run, runtime, seen, unhandled } from "./harness";
import { BIG, MANY, nameOf, ODD, TEXT, type Tokens } from "./seed";
import type { Stack } from "./stack";

const input = readInput<Stack & { readonly large: number; readonly tokens: Tokens }>();
const { version, main, closed, management, tokens, large } = input;
const agent: Agent = agentAt(main.port, management);
const as = (password: string) => ({ password });
const READER = as(tokens.reader);
const verify = { mode: "verify-full", caCert: input.ca };
const range = (count: number) => Array.from({ length: count }, (_, at) => at);
const NOT_WHOLE = "This token may not read everything, so the list is not whole.";

console.log(`Consul ${version} under ${runtime}`);

await check("a token opens in the clear and over TLS, and each wrong one is told", async () => {
  for (const [port, tls] of [
    [main.port, undefined],
    [main.tlsPort, verify],
    [main.tlsPort, { ...verify, mode: "verify-ca" }],
    [main.tlsPort, { mode: "require" }],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const handle = await open(port, READER, tls === undefined ? {} : { tls });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(handle, "kv get app/text")).rows[0]?.value, TEXT);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await close(handle);
  }
  const unknown = "The server does not know this ACL token, or it has expired.";
  equal(await refusal(open(main.port, as("99999999-0000-0000-0000-000000000000"))), unknown);
  equal(await refusal(open(main.port, { ...READER, database: "nowhere" })), "This agent knows no datacenter nowhere.");
});

await check("each wrong port and certificate is told, and nothing falls back to the clear", async () => {
  equal(
    await refusal(open(main.port, READER, { tls: verify })),
    "The agent does not speak TLS on this port. Its HTTPS port is usually 8501.",
  );
  equal(await refusal(open(main.tlsPort, READER)), "The agent speaks TLS on this port. Choose an SSL mode.");
  const other = await refusal(open(main.tlsPort, READER, { tls: { ...verify, caCert: input.otherCa } }));
  equal(other.startsWith("The agent's certificate could not be verified"), true);
  equal(
    await refusal(open(closed.tlsPort, {}, { tls: verify })),
    "The agent asks for a client certificate (verify_incoming). Give one under SSL / TLS.",
  );
  const certified = { ...verify, clientCert: input.clientCert, clientKey: input.clientKey };
  const handle = await open(closed.tlsPort, {}, { tls: certified });
  equal((await run(handle, "catalog services")).rows, [{ service: "consul", tags: [] }]);
  await close(handle);
});

await check("an agent that takes PUT from elsewhere alone lists keys, and is told in Test Connection", async () => {
  const handle = await open(closed.port);
  equal((await run(handle, "kv get -keys")).rows, []);
  const told = await refusal(run(handle, "kv get a"));
  equal(told.includes("allow_write_http_from"), true);
  const { cautions } = await impl.testConnection.check(handle, context());
  equal(cautions, [
    { id: "values-not-reached", text: told },
    {
      id: "open-by-default",
      text: "This agent allows what no ACL rule forbids, and no token was given: everyone who reaches it has the same rights.",
    },
  ]);
  await close(handle);
});

await check("Test Connection says what a token does not see", async () => {
  for (const [token, expected] of [
    [tokens.reader, []],
    [tokens.part, ["not-all-readable"]],
    [tokens.none, ["not-all-readable"]],
    ["", ["no-token"]],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const handle = await open(main.port, as(token));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { cautions } = await impl.testConnection.check(handle, context());
    equal(
      cautions.map(({ id }: Loose) => id),
      expected,
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await close(handle);
  }
});

const storedBefore = await agent.stored();
const reader = await open(main.port, READER, { policy: { readOnly: true } });

await check("each form of value and of name is told as what it is", async () => {
  const { rows, warnings } = await run(reader, "kv get -recurse app/");
  equal(
    rows.map(({ key, value, encoding, flags }) => [key, value, encoding, flags]),
    [
      ["app/bytes", "AP/+AQ==", "base64", 0],
      ["app/config", '{"limit":10,"id":9007199254740993}', "utf8", 0],
      ["app/empty", "", "empty", 0],
      ["app/flags", "x", "utf8", "18446744073709551615"],
      ["app/secret/x", "nobody's", "utf8", 0],
      ["app/sub/", "a key named like its folder", "utf8", 0],
      ["app/sub/c", "3", "utf8", 0],
      ["app/text", TEXT, "utf8", 0],
    ],
  );
  equal(warnings, []);
  equal((await run(reader, "kv get -base64 app/text")).rows[0]?.value, Buffer.from(TEXT).toString("base64"));
  for (const key of ODD) {
    // oxlint-disable-next-line no-await-in-loop -- one read after another.
    equal((await run(reader, `kv get '${key}'`)).rows[0]?.value, key);
  }
  equal((await run(reader, "kv get -recurse odd/")).rows.map(({ key }) => key).toSorted(), ODD.toSorted());
  equal((await run(reader, "kv get none")).warnings, ["The key none does not exist."]);
});

await check("a level of many keys is read whole and page by page, each key once", async () => {
  const keys = range(MANY).map((at) => `many/${nameOf(at)}`);
  equal(
    (await run(reader, "kv get -recurse many/")).rows.map(({ key, value }) => [key, value]),
    keys.map((key, at) => [key, String(at)]),
  );
  for (const statement of ["kv get -recurse many/", "kv get -keys many/"]) {
    const paged: string[] = [];
    for (let offset = 0; offset <= MANY; offset += 700) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const { rows } = await run(reader, statement, { page: { limit: 700, offset } });
      paged.push(...rows.map(({ key }) => key));
    }
    equal(paged, keys);
  }
  const scanned: string[] = [];
  let cursor = "0";
  do {
    const request = { level: true, pattern: "many/", cursor, count: 1_000 };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const page = await impl.objects.keyScan(reader, request, context());
    scanned.push(...page.keys);
    ({ cursor } = page);
  } while (cursor !== "0");
  equal(scanned, keys);
});

await check("values that are too many for one answer come in parts, each one whole", async () => {
  const { rows, warnings } = await run(reader, "kv get -recurse big/");
  equal([rows.length, rows.every(({ value }) => value.length === 260_000), warnings], [BIG, true, []]);
});

await check("services, nodes and checks", async () => {
  const { rows } = await run(reader, "catalog services");
  equal(
    // Consul lists the tags of a service in no order of its own.
    rows.map(({ service, tags }) => [service, tags.toSorted()]),
    [
      ["consul", []],
      ["db", []],
      ["web", ["a,b", "t1"]],
      ["web-sidecar-proxy", []],
    ],
  );
  const [web] = (await run(reader, "health service web")).rows;
  equal(
    [web?.id, web?.node, web?.address, web?.port, web?.status, web?.passing, web?.warning, web?.nodeAddress],
    ["web1", "n1", "10.9.9.9", 80, "warning", 1, 1, "10.1.1.1"],
  );
  equal((await run(reader, "health service WEB")).rows.length, 1);
  equal((await run(reader, "health service web-sidecar-proxy")).rows[0]?.kind, "connect-proxy");
  equal((await run(reader, "health checks web")).rows[0]?.output, "line 1\nline 2");
  equal((await run(reader, "health node n1")).rows.length, 2);
  equal((await run(reader, "health state critical")).rows[0]?.checkId, "c-db");
  equal((await run(reader, "catalog nodes")).rows.map(({ node }) => node).toSorted(), ["main", "n1", "n2"]);
  equal((await run(reader, "catalog datacenters")).rows, [{ datacenter: "dc1" }]);
});

await check("the tree, the Keys panel, the sources, the overview and health", async () => {
  const tree = (request: object) => impl.objects.tree(reader, request, context());
  const { counts } = await tree({ action: "count", container: [] });
  equal(counts, { service: { count: 4 }, node: { count: 3 } });
  const { objects } = await tree({ action: "list", container: [], kind: "service" });
  equal(
    objects.map(({ name }: Loose) => name),
    ["consul", "db", "web", "web-sidecar-proxy"],
  );
  const scan = (pattern: string) =>
    impl.objects.keyScan(reader, { level: true, pattern, cursor: "0", count: 200 }, context());
  equal(
    (await scan("")).prefixes,
    ["app/", "big/", "many/", "odd/", "other/", ...(large > 0 ? ["large/"] : [])].toSorted(),
  );
  equal((await scan("app/sub/")).keys, ["app/sub/", "app/sub/c"]);
  const odd = await scan("odd/a/");
  equal([odd.keys, odd.skipped?.count], [["odd/a/b"], 2]);
  const source = async (path: string[], kind: string) =>
    (await impl.objects.source(reader, { path, kind }, context())).parts;
  equal((await source(["app/config"], "key"))[0]?.text, '{"limit":10,"id":9007199254740993}');
  const node = await source(["n1"], "node");
  equal([node.length, JSON.stringify(node).includes("a-secret-setting")], [3, false]);
  const { overview } = await impl.monitoring.panel(reader, { panel: "overview" }, context());
  equal([overview.version, overview.tableCount], [version, 4]);
  equal(
    overview.metrics.map(({ id, value }: Loose) => (id === "leader" ? [id, typeof value] : [id, value])),
    [
      ["leader", "string"],
      ["servers", 1],
      ["nodes", 3],
      ["instances", 4],
      ["critical", 1],
      ["healthy", "yes"],
      ["failure-tolerance", 0],
    ],
  );
  equal((await impl.health(reader, context())).description, `Consul ${version}`);
});

const WRITES = [
  "kv put app/text x",
  "kv put -cas -modify-index=0 app/new x",
  "kv delete app/text",
  "kv delete -recurse app/",
];
await check("a read-only connection refuses each write, and no read or refusal changed a key", async () => {
  for (const statement of WRITES) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    const told = await refusal(run(reader, statement));
    equal([told.includes("read-only"), told.endsWith("Nothing was sent.")], [true, true]);
  }
  equal((await agent.stored()) === storedBefore, true);
});

await check("a token for a part reads its part, and what is left out is said", async () => {
  const handle = await open(main.port, as(tokens.part));
  const { rows, warnings } = await run(handle, "kv get -recurse app/");
  equal([rows.length, rows.some(({ key }) => key.includes("secret")), warnings], [7, false, [NOT_WHOLE]]);
  equal(await refusal(run(handle, "kv get app/secret/x")), "This token may not read the key app/secret/x.");
  equal(
    (await run(handle, "catalog services")).rows.map(({ service }) => service),
    ["web"],
  );
  const scan = await impl.objects.keyScan(handle, { level: true, cursor: "0", count: 200 }, context());
  equal([scan.prefixes, scan.readOutcome?.scope], [["app/"], "incomplete"]);
  equal(await refusal(run(handle, "kv put app/text x")), "This token may not write this key.");
  equal(
    await refusal(run(handle, "kv delete -recurse app/")),
    "This token may not delete the keys under this prefix. Every key under the prefix needs the right to write. Nothing was deleted.",
  );
  await close(handle);
  const nobody = await open(main.port);
  equal((await run(nobody, "kv get -recurse app/")).rows, []);
  await close(nobody);
});

const writer = await open(main.port, as(tokens.writer));

await check("each write does what it says", async () => {
  const [made] = (await run(writer, "kv put -flags=42 work/a 'first one'")).rows;
  equal([made?.key, made?.created, made?.flags], ["work/a", true, 42]);
  const over = await run(writer, "kv put work/a second");
  equal([over.rows[0]?.created, over.warnings.length], [false, 1]);
  const index = over.rows[0]?.modifyIndex;
  equal(
    await refusal(run(writer, `kv put -cas -modify-index=${index - 1} work/a third`)),
    `The key work/a was changed since index ${index - 1}, or it does not exist. Read it again. Nothing was changed.`,
  );
  equal(
    await refusal(run(writer, "kv put -cas -modify-index=0 work/a third")),
    "The key work/a exists already. Nothing was changed.",
  );
  equal((await run(writer, `kv put -cas -modify-index=${index} work/a '{"a": 1}'`)).rows[0]?.created, false);
  equal((await run(writer, "kv get work/a")).rows[0]?.value, '{"a": 1}');
  await run(writer, "kv put -base64 work/a AP8=");
  equal((await run(writer, "kv get work/a")).rows[0]?.encoding, "base64");
  await run(writer, "kv put work/lines 'one\ntwo'");
  equal(await agent.value("work/lines"), "one\ntwo");
  await run(writer, "kv put -- work/dash -x");
  equal(await agent.value("work/dash"), "-x");
  equal((await refusal(run(writer, "kv delete -cas -modify-index=1 work/a"))) === "answered", false);
  equal((await run(writer, "kv delete work/a")).rows, [{ key: "work/a", deleted: true }]);
  equal((await run(writer, "kv delete work/a")).rows, [{ key: "work/a", deleted: false }]);
  await agent.put([
    ["work/app/x", "1"],
    ["work/apple", "2"],
  ]);
  equal((await run(writer, "kv delete -recurse work/app")).warnings, ["Consul does not say how many keys there were."]);
  equal([await agent.value("work/app/x"), await agent.value("work/apple")], [undefined, undefined]);
  for (const statement of ["kv delete -recurse", "kv delete -recurse ''", 'kv put work/b {"a":1}', "kv put work/b"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after another.
    equal((await refusal(run(writer, statement))).endsWith("Nothing was sent."), true);
  }
  equal(await agent.value("work/b"), undefined);
  await run(writer, "kv delete -recurse work/");
});

await check("a value above the server's bound is told, and one below it is written", async () => {
  equal((await run(writer, `kv put work/large ${"x".repeat(390_000)}`)).rows.length, 1);
  const told = await refusal(run(writer, `kv put work/large ${"y".repeat(400_000)}`));
  equal(told.includes("txn_max_req_len"), true);
  equal((await agent.value("work/large"))?.[0], "x");
  await run(writer, "kv delete work/large");
});

const ORDERS: Readonly<Record<string, readonly ("cancel" | "abort")[]>> = {
  "cancel alone": ["cancel"],
  "abort then cancel": ["abort", "cancel"],
  "cancel then abort": ["cancel", "abort"],
  "abort alone": ["abort"],
};
const TIMES = 20;
const far = await relay(main.port, 20);
const slow = await open(far.port, as(tokens.writer));
const farTls = await relay(main.tlsPort, 20);
const slowTls = await open(farTls.port, as(tokens.writer), { tls: verify });
/** Where and after how many ms a write is stopped: as it is dialled, once it left, and in a handshake of 40 ms. */
const STOPS = [
  { over: slow, ms: 0 },
  { over: slow, ms: 25 },
  { over: slowTls, ms: 15 },
] as const;
/** Runs `statement` on `over` and stops it after `ms` in the order of `steps`; answers what was told and how long it took. */
async function stopped(
  over: Loose,
  statement: string,
  steps: readonly ("cancel" | "abort")[],
  ms: number,
  runId: string,
) {
  const aborting = new AbortController();
  const work = run(over, statement, { runId, signal: aborting.signal }).then(
    () => "answered",
    ({ message }: Error) => message,
  );
  await pause(ms);
  const from = performance.now();
  for (const step of steps) {
    if (step === "abort") aborting.abort();
    else void impl.console.cancel(over, { runId }, context()).catch((error: Error) => seen.push(error.message));
  }
  return { told: await work, took: performance.now() - from };
}
const counted = (told: readonly string[]) =>
  [...new Set(told)].map((each) => `${told.filter((other) => other === each).length} x "${each}"`).join(", ");

for (const [name, steps] of Object.entries(ORDERS)) {
  // oxlint-disable-next-line no-await-in-loop -- one order after another.
  await check(`a read stopped by ${name}, ${TIMES} times`, async () => {
    const told: string[] = [];
    let longest = 0;
    for (const at of range(TIMES)) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const end = await stopped(slow, "kv get app/text", steps, at % 2 === 0 ? 0 : 25, `read-${name}`);
      told.push(end.told);
      longest = Math.max(longest, end.took);
    }
    equal([...new Set(told)], ["The request was cancelled."]);
    equal(longest < 100, true);
    equal((await run(slow, "kv get app/text")).rows[0]?.value, TEXT);
    return `told after ${longest.toFixed(0)} ms at most`;
  });
  // oxlint-disable-next-line no-await-in-loop -- as above.
  await check(`a write stopped by ${name}, ${TIMES} times, is told as it is on the server`, async () => {
    const told: string[] = [];
    for (const at of range(TIMES)) {
      const key = `work/${steps.join("-")}-${at}`;
      const { over, ms } = STOPS[at % STOPS.length]!;
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { told: end } = await stopped(over, `kv put ${key} x`, steps, ms, `write-${name}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(60);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const there = (await agent.value(key)) !== undefined;
      if (end.includes("was carried out")) equal([key, there], [key, true]);
      else if (end.endsWith("Nothing was written.")) equal([key, there], [key, false]);
      else throw new Error(`told "${end}", and the key is ${there ? "there" : "not there"}`);
      told.push(end);
    }
    const inHandshake = told.filter((_, at) => STOPS[at % STOPS.length]!.over === slowTls);
    equal([...new Set(inHandshake)], ["The request was cancelled. Nothing was written."]);
    await agent.delete("work/");
    return counted(told);
  });
}

await check(`a write whose connection is cut, ${TIMES} times, is never sent twice nor told as failed`, async () => {
  const told: string[] = [];
  let there = 0;
  for (const at of range(TIMES)) {
    const { dialled } = far;
    const work = refusal(run(slow, `kv put work/cut-${at} x`));
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    while (far.dialled === dialled) await pause(1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(at % 2 === 0 ? 5 : 30);
    far.cut();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    told.push(await work);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(60);
    equal(far.dialled, dialled + 1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if ((await agent.value(`work/cut-${at}`)) !== undefined) there += 1;
  }
  equal(
    told.every((each) => each.includes("may have been carried out")),
    true,
  );
  await agent.delete("work/");
  return `${there} of ${TIMES} are there`;
});
await close(slow);
await close(slowTls);
farTls.close();
far.close();

await check("pages miss nothing and repeat nothing while others write and delete", async () => {
  const stay = range(1_000).map((at) => `work/moving/${nameOf(at)}`);
  await agent.put(stay.map((key) => [key, "stays"] as const));
  const over = new AbortController();
  let writes = 0;
  const busy = (async () => {
    while (!over.signal.aborted) {
      const key = `${stay[(writes * 379) % 1_000]}x`;
      // oxlint-disable-next-line no-await-in-loop -- one write after another, beside the reads.
      await agent.put([[key, "goes"]]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await agent.delete(key);
      writes += 2;
    }
  })();
  for (const _ of range(40)) {
    const keys: string[] = [];
    for (let offset = 0; ; offset += 100) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const { rows } = await run(writer, "kv get -recurse work/moving/", { page: { limit: 100, offset } });
      keys.push(...rows.map(({ key }) => key));
      if (rows.length < 100) break;
    }
    equal(
      keys.filter((key) => !key.endsWith("x")),
      stay,
    );
    equal(keys.length, new Set(keys).size);
  }
  over.abort();
  await busy;
  await agent.delete("work/");
  return `beside ${writes} writes`;
});

if (large > 0) {
  await check(`a level of ${large} keys`, async () => {
    const ms = (from: number) => `${Math.round(performance.now() - from)} ms`;
    let from = performance.now();
    const request = { level: true, pattern: "large/", cursor: "0", count: 200 };
    equal((await impl.objects.keyScan(reader, request, context())).keys.length, 200);
    const scanned = ms(from);
    from = performance.now();
    equal((await run(reader, "kv get -recurse large/", { page: { limit: 500, offset: 0 } })).rows.length, 500);
    const paged = ms(from);
    from = performance.now();
    const all = await run(reader, "kv get -keys large/");
    equal(
      all.rows.every(({ key }, at) => key === `large/${nameOf(at)}`),
      true,
    );
    const names = `${all.rows.length} names in ${ms(from)}`;
    from = performance.now();
    const values = await run(reader, "kv get -recurse large/");
    equal(
      values.rows.every(({ key }, at) => key === `large/${nameOf(at)}`),
      true,
    );
    return `a page of keys in ${scanned}, 500 values in ${paged}, ${names}, ${values.rows.length} values in ${ms(from)}: ${values.warnings.join(" ")}`;
  });
}

await check("nothing planted is another, and no token was shown", async () => {
  await close(reader);
  await close(writer);
  equal(await agent.value("app/text"), TEXT);
  equal(await agent.value("app/new"), undefined);
  const text = seen.join("\n");
  for (const token of [management, ...Object.values(tokens)]) equal(text.includes(token), false);
  equal(unhandled.map(String), []);
});
finish();
