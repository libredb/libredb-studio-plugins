/** The live check's own checks against the servers of one release (stack.ts), over the nodes that seed.ts planted. */
import { check, close, context, equal, finish, impl, type Loose, open, pause, readInput, refusal } from "./harness";
import { relay, run, runtime, seen, unhandled } from "./harness";
import { MANY, nameOf } from "./seed";
import type { Stack } from "./stack";
import { openWriter, sessionsOf } from "./writer";

const input = readInput<Stack & { readonly large: number }>();
const { version, ports, passwords, tlsPorts, large } = input;
const verify = { mode: "verify-full", caCert: input.ca };
const certified = { ...verify, clientCert: input.clientCert, clientKey: input.clientKey };
const ANN = { user: "ann", password: passwords.ann };
const SUPER = { user: "super", password: passwords.super };
const ALICE = { user: "alice", password: passwords.alice, signIn: "sasl" };
const OTHER = { user: "жук", password: passwords.жук, signIn: "sasl" };
const fipsRefuses = version !== "3.8.8";
const range = (count: number) => Array.from({ length: count }, (_, at) => at);

console.log(`ZooKeeper ${version} under ${runtime}`);
const writer = await openWriter(ports.main, `ann:${passwords.ann}`);
const sessionsBefore = await sessionsOf(ports.main);
const whoami = async (handle: Loose) => (await run(handle, "whoami")).rows.map(({ scheme, id }) => [scheme, id]);

await check("each form of sign-in opens, and the server says who it is", async () => {
  const forms: readonly (readonly [port: number, connection: object, tls: object | undefined, own: unknown])[] = [
    [ports.main, {}, undefined, []],
    [ports.main, ANN, undefined, [["digest", "ann"]]],
    [
      ports.main,
      SUPER,
      undefined,
      [
        ["digest", "super"],
        ["super", ""],
      ],
    ],
    [ports.main, ALICE, undefined, [["sasl", "alice"]]],
    [ports.main, OTHER, undefined, [["sasl", "жук"]]],
    [ports.strict, ALICE, undefined, [["sasl", "alice"]]],
    [tlsPorts.main, {}, verify, []],
    [tlsPorts.main, { ...ANN, host: "localhost" }, { mode: "require" }, [["digest", "ann"]]],
    [tlsPorts.main, ALICE, verify, [["sasl", "alice"]]],
    [tlsPorts.main, {}, certified, [["x509", "CN=client,O=Example Org"]]],
    [tlsPorts.certified, {}, certified, [["x509", "CN=client,O=Example Org"]]],
  ];
  for (const [port, connection, tls, own] of forms) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const handle = await open(port, connection, tls === undefined ? {} : { tls });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const identities = await whoami(handle);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await close(handle);
    // The server holds them as a set, whose order follows the hash of the password.
    equal(identities.filter(([scheme]) => scheme !== "ip").toSorted(), own);
  }
});

await check("each wrong sign-in and each wrong port is refused in its own words", async () => {
  const wrong =
    "The server refused the sign-in: the user or the password is wrong, or its zookeeper.fips-mode is on, as it is by default from ZooKeeper 3.9.";
  equal(await refusal(open(ports.main, { ...ALICE, password: "another" })), wrong);
  equal(await refusal(open(ports.strict, { ...ALICE, password: "another" })), wrong);
  const asDelivered = await open(ports.certified, ALICE).then(
    async (handle) => {
      await close(handle);
      return "opened";
    },
    ({ message }: Error) => message,
  );
  equal(asDelivered, fipsRefuses ? wrong : "opened");
  equal(
    await refusal(open(ports.single, ALICE)),
    "This server offers no SASL sign-in. Choose Digest, or ask for a JAAS configuration on the server.",
  );
  equal(await refusal(open(ports.strict)), "The server asks for another way to sign in. Fill in User and Password.");
  equal(await refusal(open(ports.strict, ANN)), "The server asks for another way to sign in.");
  equal(
    await refusal(open(ports.main, {}, { tls: verify })),
    "The server does not speak TLS on this port. Its secureClientPort does.",
  );
  equal((await refusal(open(tlsPorts.main))) === "answered", false);
  const unknown = await refusal(open(tlsPorts.main, {}, { tls: { ...verify, caCert: input.otherCa } }));
  equal(unknown.includes("could not be verified"), true);
  const bare = await refusal(open(tlsPorts.certified, {}, { tls: verify }));
  equal(bare.startsWith("The server asks for a client certificate."), true);
});

await check("a second connection to a server that takes one of an address is told why", async () => {
  const first = await open(ports.single);
  const second = await refusal(open(ports.single));
  equal(second.includes("maxClientCnxns"), true);
  equal((await run(first, "getAllChildrenNumber /")).rows.length, 1);
  await close(first);
});

await check("Test Connection says what is missing", async () => {
  const cases: readonly (readonly [object, readonly string[], object?])[] = [
    [{}, ["no-sign-in"]],
    [ANN, ["password-not-checked"]],
    [SUPER, ["super-user"]],
    [ALICE, []],
  ];
  for (const [connection, expected] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const handle = await open(ports.main, connection);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { cautions } = await impl.testConnection.check(handle, context());
    seen.push(JSON.stringify(cautions));
    equal(
      cautions.map(({ id }: Loose) => id),
      expected,
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await close(handle);
  }
});

const before = await writer.everything("/");
const reader = await open(ports.main, {}, { policy: { readOnly: true } });
const ann = await open(ports.main, ANN);

await check("each form of value is told as what it is", async () => {
  const { rows } = await run(reader, "ls --data /app");
  equal(
    rows.map(({ name, value, encoding, dataLength }) => [name, value, encoding, dataLength]),
    [
      ["bytes", "AP/+AQ==", "base64", 4],
      ["config", '{"limit":10,"id":9007199254740993}', "utf8", 34],
      ["empty", "", "empty", 0],
      ["live", "here", "utf8", 4],
      ["text", "grüße, 世界", "utf8", 15],
    ],
  );
  equal(
    rows.map(({ ephemeralOwner }) => ephemeralOwner === null),
    [true, true, true, false, true],
  );
  const [root] = (await run(reader, "get /")).rows;
  equal([root?.path, root?.value, root?.mtime], ["/", "", null]);
  equal((await run(reader, "get /app")).rows[0]?.value, null);
  const [figures] = (await run(reader, "stat /app")).rows;
  equal([figures?.numChildren, figures?.version, figures?.czxid.startsWith("0x")], [5, 0, true]);
  equal(
    (await run(reader, "ls /names")).rows.map(({ name }) => name),
    ['"quoted"', "-s", "a.b", "it's", "with space", "ünï", "日本"],
  );
  equal((await run(reader, `get "/names/it's"`)).rows[0]?.value, "it's");
  equal(await refusal(run(reader, "get /none")), "The node /none does not exist.");
});

await check("a level of many nodes is read whole and page by page, each node once", async () => {
  const names = range(MANY).map(nameOf);
  equal(
    (await run(reader, "ls /many")).rows.map(({ name }) => name),
    names,
  );
  const paged: string[] = [];
  for (let offset = 0; ; offset += 5_000) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows } = await run(reader, "ls /many", { page: { limit: 5_000, offset } });
    paged.push(...rows.map(({ name }) => name));
    if (rows.length < 5_000) break;
  }
  equal(paged, names);
  const keys: string[] = [];
  let cursor = "0";
  do {
    const request = { level: true, pattern: "/many/", cursor, count: 1_000 };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const page = await impl.objects.keyScan(reader, request, context());
    keys.push(...page.keys);
    ({ cursor } = page);
  } while (cursor !== "0");
  equal(
    keys,
    names.map((name) => `/many/${name}`),
  );
  equal((await run(reader, "getAllChildrenNumber /many")).rows[0]?.descendants, MANY);
});

await check("values of 900,000 bytes are cut at 256 KiB", async () => {
  const { rows, warnings } = await run(reader, "ls --data /big");
  equal(
    rows.map(({ name, value, dataLength }) => [name, value.length, value[0], dataLength]),
    ["a", "b", "c"].map((name) => [name, 262_144, name, 900_000]),
  );
  equal(warnings, ["Values were cut at 256 KiB; dataLength is the whole."]);
});

await check("a node without the right to read it is told as such, and its neighbours are read", async () => {
  const { rows, warnings } = await run(reader, "ls --data /mixed");
  equal(
    rows.map(({ name, value, access }) => [name, value, access]),
    [
      ["closed", null, "no READ"],
      ["open", "for all", null],
    ],
  );
  equal(warnings, ["Some children may not be read by this sign-in."]);
  equal(await refusal(run(reader, "get /mixed/closed")), "This sign-in may not read /mixed/closed.");
  equal((await run(ann, "get /mixed/closed")).rows[0]?.value, "secret of ann");
  const list = await run(ann, "getAcl /listed");
  equal(
    list.rows.map(({ scheme, id, permissions }) => [scheme, id, permissions]),
    [
      ["world", "anyone", "r"],
      ["digest", "ann", "cdrwa"],
      ["ip", "127.0.0.1", "cr"],
    ],
  );
  equal(list.warnings, ["The hashes of the passwords are not shown."]);
});

await check("the Keys panel, a source, the overview and health", async () => {
  const scan = (pattern: string) =>
    impl.objects.keyScan(reader, { level: true, pattern, cursor: "0", count: 200 }, context());
  const root = await scan("/");
  equal(root.prefixes.includes("/app/"), true);
  equal((await scan("/app/")).types["/app/live"], "ephemeral");
  equal((await scan("/mixed/")).types, { "/mixed/closed": "no READ", "/mixed/open": "node" });
  equal((await scan("/names/a")).keys, ["/names/a.b"]);
  const source = await impl.objects.source(ann, { path: ["/app/config"], kind: "node" }, context());
  equal(
    source.parts.map(({ id, text }: Loose) => [id, id === "data" ? text : typeof text]),
    [
      ["data", '{"limit":10,"id":9007199254740993}'],
      ["stat", "string"],
      ["access", "string"],
    ],
  );
  const { overview } = await impl.monitoring.panel(reader, { panel: "overview" }, context());
  equal([overview.version, overview.tableCount > MANY], [version, true]);
  equal(overview.metrics.find(({ id }: Loose) => id === "mode").value, "standalone");
  equal((await impl.health(reader, context())).description, `ZooKeeper ${version}`);
});

await check("a read-only connection refuses each write, and the nodes are as they were after all reads", async () => {
  const writes = [
    "create /work/a x",
    "create -s /work/a x",
    "create -c /work/a",
    "create -t 60000 /work/a x",
    "set /app/config x",
    "delete /app/empty",
    "setAcl /app world:anyone:r",
  ];
  for (const statement of writes) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    const told = await refusal(run(reader, statement));
    equal([statement, told.includes("read-only"), told.endsWith("Nothing was sent.")], [statement, true, true]);
  }
  equal(await writer.everything("/"), before);
});

await check("each write does what it says", async () => {
  const [made] = (await run(ann, "create /work/w 'first' auth::cdrwa")).rows;
  equal([made?.path, made?.version], ["/work/w", 0]);
  equal((await run(ann, "set -v 0 /work/w 'it is second'")).rows[0]?.version, 1);
  equal(
    await refusal(run(ann, "set -v 0 /work/w third")),
    "The node /work/w has another version than 0. Read it again. Nothing was changed.",
  );
  equal(await refusal(run(ann, "create /work/w x")), "The node /work/w exists already.");
  equal(await refusal(run(ann, "create /work/none/x x")), "The parent of /work/none/x does not exist.");
  equal(await refusal(run(ann, "create /app/live/x x")), "The parent is an ephemeral node, which takes no children.");
  equal((await run(ann, "get /work/w")).rows[0]?.value, "it is second");
  equal((await run(ann, "set -b /work/w AP8=")).rows[0]?.dataLength, 2);
  equal((await run(ann, "get /work/w")).rows[0]?.encoding, "base64");
  equal((await run(ann, "setAcl /work/w world:anyone:r,auth::cdrwa")).rows[0]?.aversion, 1);
  const nobody = await open(ports.main);
  equal((await run(nobody, "get /work/w")).rows.length, 1);
  equal(await refusal(run(nobody, "set /work/w x")), "This sign-in may not change /work/w.");
  equal(
    await refusal(run(nobody, "create /work/n x auth::cdrwa")),
    "The server refused the access list: an entry is wrong, or auth is used without a sign-in.",
  );
  const open_ = await run(nobody, "create /work/n");
  equal(open_.warnings.length, 1);
  equal((await run(nobody, "get /work/n")).rows[0]?.encoding, null);
  await close(nobody);
  const numbered = [await run(ann, "create -s /work/s- 1"), await run(ann, "create -s /work/s- 2")];
  equal(
    numbered.map(({ rows }) => /^\/work\/s-\d{10}$/.test(rows[0]?.path)),
    [true, true],
  );
  for (const statement of ["create /work/late x -s", "create /work/late -e", 'create /work/late {"a":1}'])
    // oxlint-disable-next-line no-await-in-loop -- one after another over one connection.
    equal((await refusal(run(ann, statement))).endsWith("Nothing was sent."), true);
  equal(await refusal(run(ann, "get /work/late")), "The node /work/late does not exist.");
  await run(ann, `create /work/late '{"a":1}' auth::cdrwa`);
  equal((await run(ann, "get /work/late")).rows[0]?.value, '{"a":1}');
  await run(ann, "delete /work/late");
  equal(await refusal(run(ann, "delete /work")), "The node /work has children. Delete them first.");
  equal((await run(ann, "create -t 600000 /work/ttl x")).rows[0]?.path, "/work/ttl");
  equal((await run(ann, "create -c /work/c")).rows[0]?.path, "/work/c");
  equal(
    await refusal(run(ann, "delete /zookeeper")),
    "The server refused the arguments. The root and /zookeeper cannot be deleted.",
  );
  for (const name of await writer.children("/work")) {
    // oxlint-disable-next-line no-await-in-loop -- one node after another.
    equal((await run(ann, `delete /work/${name}`)).rows, [{ path: `/work/${name}`, deleted: true }]);
  }
  const single = await open(ports.single);
  equal(
    await refusal(run(single, "create -t 600000 /ttl x")),
    "This server offers no nodes with a time to live (extendedTypesEnabled).",
  );
  await close(single);
});

await check("a value above the server's bound is told, and the next command is answered", async () => {
  await writer.create("/work/large", "small");
  const told = await refusal(run(ann, `set /work/large ${"x".repeat(1_048_555)}`));
  equal(told.includes("jute.maxbuffer"), true);
  equal((await run(ann, "get /work/large")).rows[0]?.value, "small");
  await writer.delete("/work/large");
});

const ORDERS: Readonly<Record<string, readonly ("cancel" | "abort")[]>> = {
  "cancel alone": ["cancel"],
  "abort then cancel": ["abort", "cancel"],
  "cancel then abort": ["cancel", "abort"],
  "abort alone": ["abort"],
};
const TIMES = 20;
const far = await relay(ports.main, 20);
const slow = await open(far.port, ANN);
/** Runs `statement` and stops it after `ms` in the order of `steps`; answers what was told and how long it took. */
async function stopped(statement: string, steps: readonly ("cancel" | "abort")[], ms: number, runId: string) {
  const aborting = new AbortController();
  const work = run(slow, statement, { runId, signal: aborting.signal }).then(
    () => "answered",
    ({ message }: Error) => message,
  );
  await pause(ms);
  const from = performance.now();
  for (const step of steps) {
    if (step === "abort") aborting.abort();
    else void impl.console.cancel(slow, { runId }, context()).catch((error: Error) => seen.push(error.message));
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
      const end = await stopped("get /big/a", steps, at % 2 === 0 ? 0 : 25, `read-${name}`);
      told.push(end.told);
      longest = Math.max(longest, end.took);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal((await run(slow, "get /app/text")).rows[0]?.value, "grüße, 世界");
    }
    equal([...new Set(told)], ["The run was stopped."]);
    equal(longest < 100, true);
    return `told after ${longest.toFixed(0)} ms at most`;
  });
  // oxlint-disable-next-line no-await-in-loop -- as above.
  await check(`a write stopped by ${name}, ${TIMES} times, is told as it is on the server`, async () => {
    const told: string[] = [];
    for (const at of range(TIMES)) {
      const path = `/work/${steps.join("-")}-${at}`;
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const { told: end } = await stopped(`create ${path} x`, steps, at % 2 === 0 ? 0 : 25, `write-${name}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(60);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const there = await writer.exists(path);
      if (end.includes("was carried out")) equal([path, there], [path, true]);
      else if (end.endsWith("Nothing was sent.")) equal([path, there], [path, false]);
      else throw new Error(`told "${end}", and the node is ${there ? "there" : "not there"}`);
      told.push(end);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (there) await writer.delete(path);
    }
    return counted(told);
  });
}

await check(
  `a write whose connection is cut, ${TIMES} times, is never sent twice and never told as failed`,
  async () => {
    const told: string[] = [];
    let there = 0;
    for (const at of range(TIMES)) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      await run(slow, "whoami");
      const work = refusal(run(slow, "create -s /work/cut- x"));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(at % 2 === 0 ? 5 : 30);
      far.cut();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      told.push(await work);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pause(60);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const made = await writer.children("/work");
      equal(made.length <= 1, true);
      there += made.length;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      for (const name of made) await writer.delete(`/work/${name}`);
    }
    equal(
      told.every((each) => each.includes("may have been carried out")),
      true,
    );
    return `${there} of ${TIMES} are there; ${counted(told)}`;
  },
);
await close(slow);
far.close();

await check("pages miss nothing and repeat nothing while others create and delete", async () => {
  await writer.create("/work/moving");
  const stay = range(1_000).map(nameOf);
  await Promise.all(stay.map((name) => writer.create(`/work/moving/${name}`)));
  const over = new AbortController();
  let writes = 0;
  const busy = (async () => {
    while (!over.signal.aborted) {
      const path = `/work/moving/${nameOf((writes * 379) % 1_000)}x`;
      // oxlint-disable-next-line no-await-in-loop -- one write after another, beside the reads.
      await writer.create(path);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await writer.delete(path);
      writes += 2;
    }
  })();
  for (const _ of range(5)) {
    const names: string[] = [];
    for (let offset = 0; ; offset += 100) {
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const { rows } = await run(ann, "ls /work/moving", { page: { limit: 100, offset } });
      names.push(...rows.map(({ name }) => name));
      if (rows.length < 100) break;
    }
    equal(
      names.filter((name) => !name.endsWith("x")),
      stay,
    );
    equal(names.length, new Set(names).size);
  }
  over.abort();
  await busy;
  await Promise.all(stay.map((name) => writer.delete(`/work/moving/${name}`)));
  await writer.delete("/work/moving");
  return `beside ${writes} writes`;
});

await check("a session that is not used is kept", async () => {
  const quiet = await relay(ports.main, 0);
  const handle = await open(quiet.port);
  await run(handle, "whoami");
  const dialled = quiet.dialled;
  await pause(17_000);
  await run(handle, "whoami");
  equal(quiet.dialled, dialled);
  await close(handle);
  quiet.close();
});

if (large > 0) {
  await check(`a level of ${large} nodes`, async () => {
    const started = performance.now();
    const request = { level: true, pattern: "/large/", cursor: "0", count: 200 };
    equal((await impl.objects.keyScan(reader, request, context())).keys.length, 200);
    const scanned = performance.now();
    const { rows } = await run(reader, "ls /large", { page: { limit: 500, offset: 0 } });
    equal(
      rows.map(({ name }) => name),
      range(500).map(nameOf),
    );
    const listed = performance.now();
    const all = await run(reader, "ls /large");
    equal(
      all.rows.every(({ name }, at) => name === nameOf(at)),
      true,
    );
    equal(all.rows.length === large || all.warnings.some((each) => each.startsWith("The result ends here.")), true);
    const ms = (from: number, to: number) => `${Math.round(to - from)} ms`;
    const whole = `${all.rows.length} rows of the whole in ${ms(listed, performance.now())}`;
    return `a page of keys in ${ms(started, scanned)}, 500 rows in ${ms(scanned, listed)}, ${whole}`;
  });
}

/** What is told of every node but the one the writes were made below. */
const others = (all: string) => all.split("\n").filter((node) => !node.startsWith("/work "));
await check("no session is left, no node is another, no secret was shown", async () => {
  await close(reader);
  await close(ann);
  await pause(200);
  equal(others(await writer.everything("/")), others(before));
  // A cut session stays on the server until its time is over, so those of the cut runs are waited for.
  const end = Date.now() + 40_000;
  // oxlint-disable-next-line no-await-in-loop -- asked again only while a session is left.
  while ((await sessionsOf(ports.main)) > sessionsBefore && Date.now() < end) await pause(500);
  equal(await sessionsOf(ports.main), sessionsBefore);
  const text = seen.join("\n");
  for (const { password } of [ANN, SUPER, ALICE, OTHER]) equal(text.includes(password), false);
  equal(unhandled.map(String), []);
});
await writer.close();
finish();
