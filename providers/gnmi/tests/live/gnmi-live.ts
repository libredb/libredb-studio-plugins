/**
 * Live check of the package's record against the three pinned fixtures (tests/live/containers.ts), one container at a
 * time: sysrepo-gnmi with 5,000 interfaces, OpenConfig's lemming with and without TLS, and gnxi's gnmi_target with a
 * password and mutual TLS.
 *
 * The package's tests replay what these targets answered, which reaches everything but the socket. What is left is
 * checked here: the handshakes and what each side refuses in them, the target's own check of a password, a level and a
 * read at the size of a real device, and that the data is the same after every read as before the first.
 *
 * It needs Docker and openssl, and prints one PASS or FAIL line for each check; a failed check fails the run. A
 * fixture that cannot start stops it, and lemming's image says why when its digest is gone. Every container is removed
 * at the end. The test runner never collects this file.
 *
 * RUN, from the repository root, under Bun and under Node.js:
 *   bun providers/gnmi/tests/live/gnmi-live.ts
 *   bun build providers/gnmi/tests/live/gnmi-live.ts --target=node --outfile "$OUT/gnmi-live.mjs" && node "$OUT/gnmi-live.mjs"
 */
import { createHash } from "node:crypto";
import type { OpenContext } from "@libredb/provider-sdk/calls";
import record from "../../src/index";
import { gnmiRowActionRequest } from "../../src/requests";
import { ORIGIN, PASSWORD, reader, USER, WRONG_PASSWORD } from "../helpers/captured-reads";
import type { CapturedTarget } from "../helpers/captures";
import { openContext } from "../helpers/served";
import { makeTlsMaterial } from "../helpers/tls-material";
import { removeContainers, startContainer } from "./containers";

const INTERFACES = 5_000;
const { impl } = record;
let failed = 0;

/** Prints what `run` found, or fails its line with what it threw. */
async function check(title: string, run: () => Promise<string>): Promise<void> {
  const started = performance.now();
  try {
    const found = await run();
    console.log(`PASS ${title}: ${found} (${Math.round(performance.now() - started)} ms)`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${title}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function must(holds: boolean, otherwise: string): void {
  if (!holds) throw new Error(otherwise);
}

type Tls = OpenContext["tls"];

async function open(
  target: CapturedTarget,
  port: number,
  opening: { tls?: Tls; password?: string; host?: string } = {},
) {
  const { tls, password = PASSWORD, host = "127.0.0.1" } = opening;
  const connection = { host, port, user: USER, password, pathOrigin: ORIGIN[target] };
  const { handle, serverVersion } = await impl.open(openContext(connection, tls === undefined ? {} : { tls }));
  return { read: reader(impl, handle), serverVersion: serverVersion ?? "not served" };
}

/** The message an open is refused with, which must hold `words`. */
async function refused(words: string, ...args: Parameters<typeof open>): Promise<string> {
  const message = await open(...args).then(
    () => "it opened",
    (error: Error) => error.message,
  );
  must(message.includes(words), `expected a refusal with "${words}", got: ${message}`);
  must(!message.includes(PASSWORD) && !message.includes(WRONG_PASSWORD), "the refusal repeats a password");
  return message;
}

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

async function sysrepo(): Promise<void> {
  const { port } = await startContainer("sysrepo-gnmi");
  const { read, serverVersion } = await open("sysrepo-gnmi", port);
  const everything = () => read.run({ get: ["/interfaces", "/libredb-gnmi-fixture:top"], limit: 10_000 });
  const before = digest(await everything());
  await check("sysrepo-gnmi: open and top level", async () => {
    const top = await read.top();
    must(
      "objects" in top && top.objects.some(({ name }) => name === "openconfig-interfaces:interfaces"),
      "no interfaces",
    );
    return `version ${serverVersion}, ${"objects" in top ? top.objects.length : 0} nodes`;
  });
  await check("sysrepo-gnmi: a level of 5,000 entries, page by page", async () => {
    const names = new Set<string>();
    let pages = 0;
    for (let cursor: string | undefined = "0"; cursor !== undefined; pages++) {
      // oxlint-disable-next-line no-await-in-loop -- a page's cursor comes from the page before it.
      const page = await read.level("openconfig-interfaces:interfaces/", { count: 1_000, cursor });
      for (const name of page.prefixes ?? []) names.add(name);
      cursor = page.cursor === "0" ? undefined : page.cursor;
    }
    must(names.size === INTERFACES, `${names.size} names`);
    return `${names.size} names in ${pages} pages`;
  });
  await check("sysrepo-gnmi: every interface as a row", async () => {
    const { rows, warnings } = await read.run({ get: "/interfaces", limit: 10_000 });
    must(rows.length === INTERFACES && warnings.length === 0, `${rows.length} rows, ${warnings.join(" ")}`);
    return `${rows.length} rows`;
  });
  await check("sysrepo-gnmi: thirteen awkward keys each open their own entry", async () => {
    const level = await read.level("libredb-gnmi-fixture:top/", { count: 1_000 });
    const odd = (level.prefixes ?? []).filter((name) => name.includes("/odd["));
    must(odd.length === 13, `${odd.length} keys`);
    for (const name of odd) {
      // oxlint-disable-next-line no-await-in-loop -- one read after another on one session.
      const { text } = await read.source(name);
      const entry = JSON.parse(text as string) as Record<string, string>;
      const key = entry["libredb-gnmi-fixture:name"];
      must(entry["libredb-gnmi-fixture:value"] === `value of ${key}`, `${name} opened ${key}`);
      must(decodeURIComponent(name).endsWith(`odd[name=${key}]/`), `${name} opened ${key}`);
    }
    return "13 entries";
  });
  await check("sysrepo-gnmi: another module's nodes are listed by Get, and each name opens its node", async () => {
    const added = "libredb-gnmi-fixture:top/libredb-gnmi-augment:added/";
    const level = await read.level(added);
    const way = await read.levelWay();
    must(level.keys.join() === `${added}note` && level.prefixes?.join() === `${added}inner/`, JSON.stringify(level));
    must(way === "Get", `the level was read with ${way}`);
    const note = (await read.source(`${added}note`))["text"];
    const inner = (await read.source(`${added}inner/`))["text"];
    must(note === '"outer"' && typeof inner === "string" && inner.includes('"inner"'), `${note}, ${inner}`);
    return `${note}, and inner with its own note`;
  });
  await check("sysrepo-gnmi: the row action's request reads its node", async () => {
    const list = "openconfig-interfaces:interfaces/";
    const request = (path: string) =>
      JSON.parse(gnmiRowActionRequest([path], "read", { kind: "key", readOnly: true })) as object;
    const all = await read.run(request(list));
    const one = await read.run(request(`${list}interface[name=Ethernet1%2F0]/`));
    must(all.rows.length === 1_000 && one.rows.length === 1, `${all.rows.length} and ${one.rows.length} rows`);
    return `${all.columns.join(", ")}; ${all.warnings.join(" ")}`;
  });
  await check("sysrepo-gnmi: a secret is withheld, a 1 MiB leaf is cut", async () => {
    const { rows, warnings } = await read.run({ get: "/libredb-gnmi-fixture:top" });
    must(!JSON.stringify(rows).includes("fixture-secret"), "a secret is in the rows");
    must(
      warnings.some((one) => one.includes("withheld")) && warnings.some((one) => one.includes("cut")),
      warnings.join(),
    );
    return warnings.join(" ");
  });
  await check("sysrepo-gnmi: the data is as before", async () => {
    must(digest(await everything()) === before, "the answers differ");
    return before;
  });
  await read.close();
}

async function lemming(directory: string, pem: (file: string) => string): Promise<void> {
  const plain = await startContainer("lemming");
  await check("lemming: opens without Capabilities, lists by ONCE, reads leaves", async () => {
    const { read } = await retried(() => open("lemming", plain.port));
    const top = await read.top();
    const count = "objects" in top ? top.objects.length : 0;
    const { rows } = await read.run({ once: "/interfaces" });
    must(count > 0 && rows.length > 0, `${count} nodes, ${rows.length} leaves`);
    await read.close();
    return `${count} nodes, ${rows.length} leaves of /interfaces`;
  });
  await check("lemming: the row action for a target without Get reads its node, and the other names once", async () => {
    const { read } = await retried(() => open("lemming", plain.port));
    const request = (action: string) =>
      JSON.parse(gnmiRowActionRequest(["interfaces"], action, { kind: "node", readOnly: true })) as object;
    const { rows } = await read.run(request("once"));
    const failed = await read.run(request("read")).then(
      () => "it answered",
      (error: Error) => error.message,
    );
    await read.close();
    must(rows.length > 0 && failed.includes('with "once" in place of "get"'), `${rows.length} rows, ${failed}`);
    return `${rows.length} rows by once`;
  });
  await check("lemming: TLS to the port without it is refused", () =>
    refused("answered without TLS", "lemming", plain.port, { tls: { mode: "require" } }),
  );
  removeContainers();
  const { port } = await startContainer("lemming", { tls: { directory, mutual: false } });
  const caCert = pem("ca.crt");
  await check("lemming over TLS: opens with its CA, by address", async () => {
    const { read } = await retried(() => open("lemming", port, { tls: { mode: "verify-full", caCert } }));
    await read.close();
    return "opened";
  });
  await check("lemming over TLS: another CA is refused", () =>
    refused("not signed by an authority", "lemming", port, {
      tls: { mode: "verify-full", caCert: pem("other-ca.crt") },
    }),
  );
  await check("lemming over TLS: another name is refused", () =>
    refused("is for another name", "lemming", port, { host: "localhost", tls: { mode: "verify-full", caCert } }),
  );
  await check("lemming over TLS: plaintext to it is refused", () => refused("No connection", "lemming", port));
}

/** lemming listens before it serves, so its first open is tried until it answers, for at most a minute. */
async function retried<T>(run: () => Promise<T>): Promise<T> {
  for (const end = Date.now() + 60_000; ;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after another.
      return await run();
    } catch (error) {
      if (Date.now() > end) throw error;
      // oxlint-disable-next-line no-await-in-loop -- the pause between two tries.
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function gnxi(directory: string, pem: (file: string) => string): Promise<void> {
  const { port } = await startContainer("gnxi", { user: USER, password: PASSWORD, tls: { directory, mutual: true } });
  const server = { mode: "verify-full", caCert: pem("ca.crt") } as const;
  const tls = { ...server, clientCert: pem("client.crt"), clientKey: pem("client.key") };
  await check("gnxi: opens with the password and a client certificate, and reads", async () => {
    const { read, serverVersion } = await open("gnxi", port, { tls });
    const { cautions } = (await read.test()) ?? { cautions: [] };
    must(cautions.length === 0, JSON.stringify(cautions));
    const { rows, warnings } = await read.run({ get: "/system/aaa" });
    must(rows.length === 1 && warnings.some((one) => one.includes("withheld")), warnings.join());
    must((await read.level("system/")).prefixes?.length === 4, "the level by ONCE is not whole");
    await read.close();
    return `version ${serverVersion}, no caution, the admin password withheld`;
  });
  await check("gnxi: a wrong password is refused", () =>
    refused("refused this account", "gnxi", port, { tls, password: WRONG_PASSWORD }),
  );
  await check("gnxi: no client certificate is refused", () =>
    refused("client certificate", "gnxi", port, { tls: server }),
  );
}

const material = makeTlsMaterial();
try {
  await sysrepo();
  removeContainers();
  await lemming(material.directory, material.pem);
  removeContainers();
  await gnxi(material.directory, material.pem);
} finally {
  removeContainers();
  material.remove();
}
const runtime =
  process.versions["bun"] === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions["bun"]}`;
console.log(`${failed === 0 ? "Every check passed" : `${failed} checks failed`} under ${runtime}.`);
process.exit(failed === 0 ? 0 : 1);
