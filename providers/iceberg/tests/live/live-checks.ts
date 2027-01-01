/**
 * The checks of one catalog, as iceberg-live.ts runs them under each runtime: what the tree, the source and each
 * command answer, every odd name, the pages, the ways to be wrong, a stop, and that no key the catalog sent and no
 * secret of the connection is in anything the package said.
 */
import { spelled } from "../../src/names";
import { type Admin, factsOf, listAll, type Loose, ownToken, send, signedToken, stateOf } from "./admin";
import {
  cautions,
  check,
  close,
  context,
  equal,
  finish,
  health,
  impl,
  open,
  pause,
  proxied,
  type Proxy,
  readInput,
  refusal,
  run,
  runtime,
  seen,
  sourceOf,
  tokenServer,
  tree,
  unhandled,
} from "./harness";
import { FIRST_ID, PLANTED, type Seeded } from "./seed";
import type { Keys, Stack } from "./stack";

export interface Input extends Stack {
  /** The administrator, without its functions. */
  readonly admin: Omit<Admin, "go">;
  readonly seeded: Seeded;
}

const input = readInput<Input>();
const { product, port, root, reader, store, client, signInKey, seeded } = input;
const facts = factsOf(product);
const admin: Admin = {
  ...input.admin,
  go: (method, path) => send(port, method, `${input.admin.root}${path}`, { headers: input.admin.headers }),
};
const isPolaris = product === "polaris-1.10.0";
const isSeaweed = product === "seaweedfs-4.60";
console.log(`\n${product}, ${runtime}`);

const proxy: Proxy = await proxied(port, facts.base);
const tokens =
  signInKey === undefined
    ? undefined
    : await tokenServer(client, () => ({ token: signedToken(signInKey), seconds: 3_600 }));

const place = {
  ...(facts.base === "" ? {} : { apiPath: facts.base }),
  ...(facts.warehouse === undefined ? {} : { warehouse: facts.warehouse }),
};
const withUser = (user: Keys, oauthScope: string) => ({
  authMethod: "oauth",
  user: user.id,
  password: user.secret,
  oauthScope,
});
const signIn =
  tokens !== undefined
    ? { ...withUser(client, "lakekeeper"), tokenUrl: `http://127.0.0.1:${tokens.port}/token` }
    : isPolaris
      ? withUser(root, "PRINCIPAL_ROLE:ALL")
      : isSeaweed
        ? withUser(store, "catalog")
        : {};
const connection = { ...place, ...signIn };
const opened = async (more: object = {}) => open(proxy.port, { ...connection, ...more });
const before = await stateOf(admin);
const handle = await opened();
const named = (parts: readonly string[]) => `'${spelled(parts).replaceAll("'", `'\\''`)}'`;

await check("Test Connection and the health", async () => {
  const { description } = await health(handle);
  const { cautions: all } = await cautions(handle);
  return `${description}; ${all.map(({ id }: Loose) => id).join(", ") || "no caution"}`;
});

await check("the tree has every namespace and every table", async () => {
  const first = (await listAll(admin, "namespaces", "namespaces")) as string[][];
  const { containers } = await tree(handle, { action: "containers" });
  const names: string[] = containers.map(({ path }: Loose) => path[0]);
  const missing = first.map((parts) => spelled(parts)).filter((name) => !names.includes(name));
  // A name that no address can hold, and one with a control character, is no part of the tree.
  const told = missing.filter((name) => !['""', '"."', '".."', '"a\u001fb"'].includes(name));
  equal(told, []);
  equal(names.includes("shop.eu"), facts.nested);
  equal(new Set(names).size, names.length);
  const { objects } = await tree(handle, { action: "list", container: ["shop"], kind: "table" });
  const tables: string[] = objects.map(({ name }: Loose) => name);
  equal(
    ["orders", "customers", ...seeded.oddTables]
      .filter((name) => !tables.includes(name))
      .filter((name) => name !== "." && name !== ".." && name !== "a\u001fb"),
    [],
  );
  const { counts } = await tree(handle, { action: "count", container: ["shop"] });
  equal(counts.table, { count: tables.length });
  equal(facts.views ? counts.view : "unavailable" in counts.view, facts.views ? { count: 1 } : true);
  return `${names.length} namespaces, ${tables.length} tables`;
});

await check("the columns of a table, and of many at once", async () => {
  const { detail } = await tree(handle, { action: "describe", path: ["shop", "orders"], kind: "table" });
  const columns = detail.columns.map(({ name, type }: Loose) => `${name} ${type}`);
  equal(columns.slice(0, 3), ["id long", "placed timestamptz", "amount decimal(10, 2)"]);
  const { details, truncated } = await tree(handle, { action: "describeMany", container: ["shop"], kind: "table" });
  equal(
    details.some(({ path }: Loose) => path[1] === "orders"),
    true,
  );
  return `${details.length} described. ${truncated?.reason ?? ""}`;
});

await check("the source", async () => {
  const { parts } = await sourceOf(handle, ["shop", "orders"], "table");
  equal(parts[0].text.includes('"(withheld)"'), true);
  if (!facts.views) return "no views";
  const view = await sourceOf(handle, ["shop", "big_orders"], "view");
  equal(view.parts[0].text.includes("SELECT id, amount\nFROM orders"), true);
  return view.parts.map(({ label }: Loose) => label).join(", ");
});

const kept = facts.keepsHistory ? 5 : 1;
const lastId = String(FIRST_ID + BigInt(7_919 * 4));
await check("the snapshots and the history, to the last digit", async () => {
  const { rows, notices } = await run(handle, "snapshots shop.orders");
  equal([rows.length, String(rows[0]?.snapshot_id), rows[0]?.total_records], [kept, lastId, 50]);
  const history = await run(handle, "history shop.orders");
  equal(history.rows.map(({ snapshot_id: id }) => String(id)).includes(lastId), true);
  return `${rows.length} snapshots, ${history.rows.length} entries. ${notices.join(" ")}`;
});

await check("the other commands", async () => {
  const schema = await run(handle, "schema shop.orders");
  equal(
    schema.rows.slice(3, 6).map(({ name, type }) => [name, type]),
    [
      ["customer", "struct<name: string, city: string>"],
      ["customer.name", "string"],
      ["customer.city", "string"],
    ],
  );
  const refs = await run(handle, "list-refs --type branch shop.orders");
  equal(
    refs.rows.map(({ name }) => name),
    ["main"],
  );
  const spec = await run(handle, "spec shop.orders");
  const about = await run(handle, "describe shop.orders");
  const figures = Object.fromEntries(about.rows.map(({ property, value }) => [property, value]));
  equal([String(figures.current_snapshot_id), figures.records], [lastId, 50]);
  equal((await run(handle, "snapshots shop.customers")).rows, []);
  return `${spec.rows.length} partition fields`;
});

await check("a property is shown by its name alone", async () => {
  const { rows, notices } = await run(handle, "properties get table shop.orders");
  const shown = Object.fromEntries(rows.map(({ name, value }) => [name, value]));
  equal([shown["my.unknown.name"], shown["comment"]], ["(withheld)", "orders of the shop"]);
  const of = await run(handle, "properties get namespace shop");
  return `${notices.join(" ")} Of the namespace: ${of.rows.map(({ name }) => name).join(", ")}`;
});

await check("every odd name is listed, described and read", async () => {
  /** What was not read, each with its names. */
  const refused = new Map<string, Set<string>>();
  const refuse = (name: string, why: string) =>
    refused.set(why, (refused.get(why) ?? new Set<string>()).add(JSON.stringify(name)));
  for (const name of seeded.oddTables) {
    const path = named(["shop", name]);
    for (const command of ["describe --entity table", "snapshots", "spec", "properties get table"]) {
      const full = spelled(["shop", name]);
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const told = await run(handle, `${command} ${path}`).then(
        ({ rows }) => (command.startsWith("describe") ? rows[1]?.value : full),
        ({ message }: Error) => message,
      );
      if (told !== full) refuse(name, told);
    }
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const detail = await refusal(tree(handle, { action: "describe", path: ["shop", name], kind: "table" }));
    if (!detail.startsWith("answered")) refuse(name, detail);
  }
  for (const name of seeded.oddNamespaces) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const told = await run(handle, `describe --entity namespace ${named([name])}`).then(
      ({ rows }) => rows[1]?.value,
      ({ message }: Error) => message,
    );
    if (told !== spelled([name])) refuse(name, `as a namespace: ${told}`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { counts } = await tree(handle, { action: "count", container: [spelled([name])] }).catch(
      ({ message }: Error) => ({ counts: { table: { unavailable: message } } }),
    );
    if ("unavailable" in counts.table) refuse(name, `as a namespace of the tree: ${counts.table.unavailable}`);
  }
  const taken = `${seeded.oddTables.length} tables, ${seeded.oddNamespaces.length} namespaces`;
  const lines = [...refused].map(([why, names]) => `\n          ${[...names].join(" ")} ${why}`);
  return `${taken}${lines.length === 0 ? "" : "; not read:"}${lines.join("")}`;
});

await check("what is not there", async () => {
  const told = [
    await refusal(run(handle, "describe shop.none")),
    await refusal(run(handle, "snapshots shop.none")),
    await refusal(run(handle, "list none")),
    await refusal(tree(handle, { action: "list", container: ["none"], kind: "table" })),
  ];
  equal(
    told.filter((each) => each.startsWith("answered")),
    [],
  );
  return told.join(" | ");
});

if (seeded.large > 0) {
  await check("a large table, page after page", async () => {
    if (!facts.keepsHistory) return "this catalog keeps one snapshot";
    const from = proxy.asked.length;
    const ids: string[] = [];
    while (ids.length < seeded.large) {
      const page = { limit: 500, offset: ids.length };
      // oxlint-disable-next-line no-await-in-loop -- as "Load more" asks for them.
      const { rows } = await run(handle, "snapshots lab.large", { page });
      if (rows.length === 0) break;
      ids.push(...rows.map(({ snapshot_id: id }) => String(id)));
    }
    equal([ids.length, new Set(ids).size], [seeded.large, seeded.large]);
    equal(ids.at(-1), String(FIRST_ID));
    return `${ids.length} snapshots in pages of 500, ${proxy.asked.length - from} request(s)`;
  });

  await check("a stop, in four orders", async () => {
    proxy.delayMs = 2_000;
    for (const order of [["cancel"], ["abort"], ["cancel", "abort"], ["abort", "cancel"]]) {
      const [stop, givenUp] = [new AbortController(), proxy.givenUp];
      const running = refusal(run(handle, "describe lab.large", { runId: "one", signal: stop.signal }));
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      await pause(100);
      for (const step of order) {
        if (step === "abort") stop.abort();
        // oxlint-disable-next-line no-await-in-loop -- the order is what is tested.
        else await impl.console.cancel(handle, { runId: "one" }, context());
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      equal(await running, "The request was cancelled.");
      // oxlint-disable-next-line no-await-in-loop -- the proxy hears of it a moment later.
      for (let at = 0; at < 50 && proxy.givenUp === givenUp; at += 1) await pause(20);
      equal(proxy.givenUp > givenUp, true);
    }
    proxy.delayMs = 0;
    equal((await run(handle, "describe lab.large", { runId: "one" })).rows.length > 0, true);
  });
}

await check("a wrong address, a wrong warehouse and a wrong sign-in", async () => {
  const told: string[] = [];
  const refusedOpen = async (more: object) => told.push(await refusal(opened(more)));
  await refusedOpen({ apiPath: "/none/such" });
  // The token is asked for first, and its address stands below the same path where there is no Token URL.
  const asksThere = isPolaris || isSeaweed;
  const wrongPath = asksThere ? "No token" : "Nothing answers as an Iceberg REST catalog at /none/such.";
  equal([told[0]?.startsWith(wrongPath), told[0]], [true, told[0]]);
  if (facts.knowsWarehouses) {
    await refusedOpen({ warehouse: "none-such" });
    equal(told[1], "The catalog has no warehouse none-such, or this sign-in may not use it.");
  }
  if ("authMethod" in signIn) {
    await refusedOpen({ password: "not-the-secret-at-all" });
    await refusedOpen({ authMethod: "token", user: "", password: "not-a-token-at-all", oauthScope: "", tokenUrl: "" });
    await refusedOpen({ authMethod: "none", user: "", password: "", oauthScope: "", tokenUrl: "" });
  }
  equal(
    told.filter((each) => each.startsWith("answered")),
    [],
  );
  return told.join(" | ");
});

if (isPolaris || isSeaweed) {
  await check("a token that was made elsewhere signs in too", async () => {
    const scope = isPolaris ? "PRINCIPAL_ROLE:ALL" : "catalog";
    const password = (await ownToken(port, facts.base, isPolaris ? root : store, scope)) as string;
    const other = await open(proxy.port, { ...place, authMethod: "token", password });
    equal((await run(other, "snapshots shop.orders")).rows.length, kept);
    await close(other);
  });
}

if (isSeaweed) {
  await check("the keys of the store sign in with an AWS signature", async () => {
    const aws = { ...place, authMethod: "sigv4", user: store.id, password: store.secret, region: "us-east-1" };
    const other = await open(proxy.port, aws);
    equal((await run(other, "snapshots shop.orders")).rows.length, kept);
    equal((await run(other, "list shop.eu")).rows, [{ kind: "table", name: "shop.eu.deep" }]);
    const { containers } = await tree(other, { action: "containers" });
    await close(other);
    return `${containers.length} namespaces; a wrong one: ${await refusal(open(proxy.port, { ...aws, password: "wrong-secret-wrong-secret" }))}`;
  });
  await check("a user without the right is refused at the opening", async () => {
    const told = await refusal(open(proxy.port, { ...place, ...withUser(reader, "catalog") }));
    equal(told.startsWith("answered"), false);
    return told;
  });
}

if (tokens !== undefined && signInKey !== undefined) {
  await check("one token is asked for once, and again when it has run out", async () => {
    const given = tokens.give;
    const from = tokens.asked;
    const other = await opened();
    await Promise.all(["list", "list shop", "describe shop.orders"].map((each) => run(other, each)));
    equal(tokens.asked - from, 1);
    await close(other);
    // The first token is for somebody else, as one that is no longer good is refused.
    let count = 0;
    tokens.give = () => {
      count += 1;
      return { token: signedToken(signInKey, { audience: count === 2 ? "other" : "lakekeeper" }), seconds: 61 };
    };
    const short = await opened();
    await pause(3_000);
    await run(short, "list shop");
    await close(short);
    tokens.give = given;
    return `${count} tokens where the second is refused`;
  });
}

await check("nothing but the closed table was asked for", async () => {
  equal(proxy.strays, []);
  const methods = new Set(proxy.asked.map((each) => each.split(" ")[0]));
  return `${proxy.asked.length} requests, ${[...methods].join(" and ")}`;
});

await check("no key and no secret is in anything that was said", async () => {
  const users = [root, reader, store, client].map(({ secret }) => secret);
  const secrets = [...PLANTED, ...users, ...proxy.secrets].filter((each) => each !== "");
  const all = seen.join("\n");
  equal(secrets.filter((each) => all.includes(each) || all.includes(JSON.stringify(each).slice(1, -1))).length, 0);
  return `${secrets.length} looked for in ${seen.length} answers of ${all.length} characters`;
});

await close(handle);
await check("the catalog is as it was", async () => equal((await stateOf(admin)) === before, true));
await check("no failure went unhandled", async () => equal(unhandled.map(String), []));
proxy.close();
tokens?.close();
finish();
