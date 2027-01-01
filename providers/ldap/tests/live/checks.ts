/** The live check's own checks against one server (stack.ts), over the directory that seed.ts makes. */
import { isClosed } from "../../src/closed";
import {
  check,
  equal,
  finish,
  holds,
  input,
  open,
  opening,
  refusal,
  relay,
  runtime,
  seen,
  type Session,
} from "./harness";
import { type Page, unhandled } from "./harness";
import { CHANGED, ODD_NAMES, PEOPLE } from "./seed";
import { openWriter, type RawEntry } from "./writer";

const { product, version, base, port, tlsPort, admin, reader, config, bare, client, word, large } = input;
const isSamba = product === "Samba AD";
const isOpenLdap = product === "OpenLDAP";
const verify = { mode: "verify-full", caCert: input.ca };
const START = { tlsStart: "starttls" };
const ANONYMOUS = { signIn: "anonymous" };
const RUNS = 200;
const key = isSamba ? "cn" : "uid";
/** Between quotes, as a shell reads it. */
const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
const names = (page: Pick<Page, "rows">): readonly string[] => page.rows.map(({ dn }) => dn as string);
const sorted = (texts: readonly string[]): readonly string[] => texts.toSorted();
const MIB = 1_048_576;
const held = (): number => Math.round(process.memoryUsage.rss() / MIB);

/** The same numbers in each run. */
let state = 7;
const random = (below: number): number => {
  state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
  return state % below;
};

/** What stands behind the first comma of a name that no backslash is in front of. */
const parentOf = (dn: string): string => /^(?:\\[^]|[^\\,])*,([^]*)$/.exec(dn)?.[1] ?? "";

/** What changes as somebody signs in, or as the server keeps its own accounts. */
const MOVING =
  /^(lastLogon.*|logonCount|badPasswordTime|badPwdCount|lockoutTime|dSCorePropagationData|nsds.*|entryCSN|contextCSN|numSubordinates|uSNChanged|whenChanged)$/i;
const linesOf = (entries: readonly RawEntry[]): readonly string[] =>
  entries
    .map(({ dn, attributes }) => {
      const kept = [...attributes].filter(([name]) => !MOVING.test(name));
      return `${dn}|${kept
        .map(([name, values]) => `${name}=${sorted(values.map((value) => value.toString("base64"))).join()}`)
        .toSorted()
        .join("|")}`;
    })
    .toSorted();

console.log(`${product} ${version} under ${runtime}`);
const writer = await openWriter(port, admin.user, admin.password);
/** Every entry but those of the large level, as another client reads it. */
const readModel = async (): Promise<readonly RawEntry[]> => {
  // A server that is copied to others adds an entry of its own for that, in its own time.
  const isLeftOut = /^(?:uid=l\d{6},ou=large|cn=members|uid=photo|uid=wide|cn=repl keep alive \d+),/i;
  return (await writer.read(base)).filter(({ dn }) => !isLeftOut.test(dn));
};
/** The level the checks themselves change has another history afterwards. */
const isChanged = ({ dn }: RawEntry): boolean => `,${dn}`.toLowerCase().endsWith(`,ou=changed,${base}`.toLowerCase());
const before = await readModel();
const counted = await relay(port);
const session = await open(counted.port, { ...admin, database: base });

await check("each form of sign-in opens, in the clear, with TLS and with StartTLS", async () => {
  const certificate = client === undefined ? undefined : { ...verify, clientCert: client.cert, clientKey: client.key };
  const forms: readonly (readonly [port: number, connection: object, tls?: object])[] = [
    [port, reader],
    [port, admin],
    [port, { ...reader, ...START }, verify],
    [tlsPort, reader, verify],
    [tlsPort, { ...reader, host: "localhost" }, verify],
    [tlsPort, reader, { mode: "require" }],
    ...(certificate === undefined
      ? []
      : ([
          [tlsPort, { signIn: "certificate" }, certificate],
          [port, { signIn: "certificate", ...START }, certificate],
        ] as const)),
  ];
  for (const [at, connection, tls] of forms) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const opened = await open(at, { ...connection, database: base }, tls);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { rows } = await opened.run(`ldapsearch -s one ${quoted(`(ou=people)`)} ou`);
    equal(rows.length, 1, JSON.stringify(tls?.constructor === Object ? "TLS" : "plain"));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await opened.close();
  }
  const anonymous = await open(port, ANONYMOUS);
  const contexts = (await anonymous.scan()).keys.length;
  const answer = await refusal(anonymous.run(`ldapsearch -b ${quoted(base)} 1.1`));
  await anonymous.close();
  return `${forms.length} forms; an anonymous reader sees ${contexts} contexts, and its search is told: ${answer}`;
});

await check(
  "each wrong sign-in, certificate and port is refused in its own words, and no password is in them",
  async () => {
    const wrong = { ...reader, password: `${word}-wrong` };
    const elsewhere = await relay(tlsPort, 0, "127.0.0.2");
    const said: Record<string, string> = {
      "a wrong password": await opening(port, wrong),
      "nobody of that name": await opening(port, { user: `cn=nobody,${base}`, password: `${word}-wrong` }),
      "another authority": await opening(tlsPort, reader, { mode: "verify-full", caCert: input.otherCa }),
      "a certificate for another name": await opening(elsewhere.port, { ...reader, host: "127.0.0.2" }, verify),
      "TLS on the plain port": await opening(port, reader, verify),
      "plain LDAP on the TLS port": await opening(tlsPort, reader),
      "StartTLS on the TLS port": await opening(tlsPort, { ...reader, ...START }, verify),
    };
    if (bare !== undefined)
      said["StartTLS on a server without TLS"] = await opening(bare, { ...reader, ...START }, verify);
    elsewhere.close();
    const openings: Readonly<Record<string, RegExp>> = {
      "a wrong password": /^(The server refused User or Password|User or Password is wrong)\./,
      "another authority": /could not be verified/,
      "a certificate for another name": /is not for|could not be verified|another name/,
      "TLS on the plain port": /plain LDAP/,
      "plain LDAP on the TLS port": /may want TLS/,
    };
    for (const [name, form] of Object.entries(openings)) holds(form.test(said[name] ?? ""), `${name}: ${said[name]}`);
    for (const [name, sentence] of Object.entries(said)) holds(sentence !== "answered", `${name} was answered`);
    return Object.entries(said)
      .map(([name, sentence]) => `\n          ${name}: ${sentence}`)
      .join("");
  },
);

await check(`${RUNS} random searches answer what another client read`, async () => {
  const attributes = isSamba ? ["cn", "name", "sn"] : ["cn", "uid", "mail", "sn"];
  const fold = (value: string): string => value.toLowerCase().replaceAll(/ +/g, " ").trim();
  const kinds: Record<string, number> = {};
  for (let at = 0; at < RUNS; at += 1) {
    const entry = before[random(before.length)] as RawEntry;
    const kind = ["base", "level", "value"][random(3)] as string;
    let want: readonly string[] = [entry.dn];
    let text = `ldapsearch -b ${quoted(entry.dn)} -s base 1.1`;
    if (kind === "level") {
      text = `ldapsearch -b ${quoted(entry.dn)} -s one 1.1`;
      want = before.filter(({ dn }) => parentOf(dn).toLowerCase() === entry.dn.toLowerCase()).map(({ dn }) => dn);
      if (large > 0 && /^ou=large|^dc=/i.test(entry.dn)) continue;
    } else if (kind === "value") {
      const name = attributes[random(attributes.length)] as string;
      const value = entry.attributes.get(name)?.[0]?.toString("utf8");
      if (value === undefined) continue;
      const escaped = value.replaceAll(/[\\*()\0]/g, (sign) => `\\${sign.charCodeAt(0).toString(16).padStart(2, "0")}`);
      text = `ldapsearch -b ${quoted(base)} ${quoted(`(${name}=${escaped})`)} 1.1`;
      const isAsked = (each: string): boolean => fold(each) === fold(value);
      want = before
        .filter((each) => each.attributes.get(name)?.some((other) => isAsked(other.toString("utf8"))))
        .map(({ dn }) => dn);
    }
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    // oxlint-disable-next-line no-await-in-loop -- one search after another.
    const page = await session.run(text);
    equal(sorted(names(page)), sorted(want), text);
    equal(page.rowCount, want.length, text);
  }
  return JSON.stringify(kinds);
});

await check("pages of 100 give each person once, and say nothing before the last", async () => {
  const text = `ldapsearch -b ${quoted(`ou=people,${base}`)} -s one cn`;
  const all: string[] = [];
  let last: Page | undefined;
  for (let offset = 0; offset < PEOPLE; offset += 100) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    last = await session.run(text, { limit: 101, offset });
    all.push(...names(last).slice(0, 100));
    equal(last.notices, [], `page at ${offset}:`);
  }
  equal([all.length, new Set(all).size, last?.rowCount], [PEOPLE, PEOPLE, PEOPLE]);
  const some = await session.run(`ldapsearch -z 20 -b ${quoted(`ou=people,${base}`)} cn`);
  equal(
    [some.rows.length, some.notices],
    [20, [`The answer ends at -z 20; the server ${some.notices[0]?.includes("may have") ? "may have" : "has"} more.`]],
  );
});

await check(
  `${RUNS} reads of a level that is changed between its pages miss and double no entry that stayed`,
  async () => {
    const level = `ou=changed,${base}`;
    const text = `ldapsearch -b ${quoted(level)} -s one`;
    const classes = isSamba ? ["contact"] : ["top", "person", "organizationalPerson", "inetOrgPerson"];
    const add = (name: string) =>
      writer.add(`${key}=${name},${level}`, {
        objectClass: classes,
        ...(isSamba ? {} : { uid: [name] }),
        cn: [name],
        sn: ["changed"],
      });
    const present = new Set(Array.from({ length: CHANGED }, (_, at) => `c${String(at).padStart(4, "0")}`));
    const told: Record<string, number> = {};
    let fresh = 0;
    let changes = 0;
    for (let round = 0; round < RUNS; round += 1) {
      const stayed = new Set(present);
      const found: string[] = [];
      for (let offset = 0, goesOn = true; goesOn; offset += 90) {
        // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
        const page = await session.run(text, { limit: 91, offset }).catch((error: Error) => error.message);
        if (typeof page === "string") {
          told[page] = (told[page] ?? 0) + 1;
          stayed.clear();
          break;
        }
        for (const notice of page.notices) told[notice] = (told[notice] ?? 0) + 1;
        found.push(...names(page).slice(0, 90));
        goesOn = page.rows.length > 90;
        if (!goesOn) break;
        const own = [...present];
        const name = own[random(own.length)] as string;
        const dn = `${key}=${name},${level}`;
        const next = `n${String(fresh).padStart(5, "0")}`;
        fresh += 1;
        changes += 1;
        const kind = random(3);
        // oxlint-disable-next-line no-await-in-loop -- changed between two pages.
        if (kind === 0) await add(next);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        else if (kind === 1) await writer.remove(dn);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        else await writer.rename(dn, `${key}=${next}`);
        if (kind !== 0) {
          present.delete(name);
          stayed.delete(name);
        }
        if (kind !== 1) present.add(next);
      }
      const times = new Map<string, number>();
      for (const dn of found) {
        const name = /^[^=]*=([^,]*)/.exec(dn)?.[1] ?? "";
        times.set(name, (times.get(name) ?? 0) + 1);
      }
      const wrong = [...stayed].filter((name) => times.get(name) !== 1);
      equal(wrong, [], `round ${round}:`);
    }
    const first = new Set(Array.from({ length: CHANGED }, (_, at) => `c${String(at).padStart(4, "0")}`));
    for (const name of present) {
      // oxlint-disable-next-line no-await-in-loop -- one change after another.
      if (!first.has(name)) await writer.remove(`${key}=${name},${level}`);
    }
    for (const name of first) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (!present.has(name)) await add(name);
    }
    return `${changes} changes; beside the entries: ${JSON.stringify(told)}`;
  },
);

/** Every key of a level, over its pages. */
async function level(of: Session, pattern: string, count = 1_000): Promise<{ keys: string[]; notes: Set<string> }> {
  const keys: string[] = [];
  const notes = new Set<string>();
  for (let cursor = "0", isFirst = true; isFirst || cursor !== "0"; isFirst = false) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const page = await of.scan(pattern, cursor, count);
    keys.push(...page.keys);
    if (page.readOutcome !== undefined) notes.add(page.readOutcome.endReason);
    ({ cursor } = page);
  }
  return { keys, notes };
}

await check("the key browser goes down to names of every kind, and each has its source", async () => {
  const top = await session.scan();
  const own = top.keys.find((each: string) => each.toLowerCase() === base.toLowerCase());
  holds(own !== undefined, `the base is none of ${top.keys.join(" | ")}`);
  const below = await level(session, `${own}/`);
  const odd = below.keys.find((each) => /\/ou=odd$/i.test(each));
  const { keys } = await level(session, `${odd}/`, 5);
  const model = before.filter(({ dn }) => parentOf(dn).toLowerCase() === `ou=odd,${base}`.toLowerCase());
  equal([keys.length, model.length], [ODD_NAMES.length, ODD_NAMES.length]);
  const found: string[] = [];
  for (const each of keys) {
    // oxlint-disable-next-line no-await-in-loop -- one source after another.
    const [part] = (await session.source(each)).parts;
    const [, colons, value = ""] = /^dn(::?) (.*)$/m.exec(part.text) ?? [];
    found.push(colons === "::" ? Buffer.from(value, "base64").toString("utf8") : value);
  }
  equal(sorted(found), sorted(model.map(({ dn }) => dn)));
  const typed = await session.scan(
    `${own}/ou=people/`.replace(
      /ou=people/,
      below.keys
        .find((each) => /\/ou=people$/i.test(each))
        ?.split("/")
        .at(-1) ?? "",
    ) + `${isSamba ? "CN" : "uid"}=user19`,
  );
  equal(typed.keys.length, 111);
  return `${top.keys.length} contexts, ${below.keys.length} entries below the base, ${keys.length} names`;
});

await check("the schema is listed, and each class is described", async () => {
  const { counts } = await session.tree({ action: "count", container: [] });
  const { objects } = await session.tree({ action: "list", container: [], kind: "object_class" });
  const { details, truncated } = await session.tree({ action: "describeMany", container: [], kind: "object_class" });
  equal([objects.length, details.length, truncated], [counts.object_class.count, counts.object_class.count, undefined]);
  const { detail } = await session.tree({ action: "describe", kind: "object_class", path: ["person"] });
  const columns = detail.columns.map(({ name, type }: { name: string; type: string }) => `${name} ${type}`);
  holds(columns.includes("userPassword withheld"), `person has ${columns.join(", ")}`);
  return `${counts.object_class.count} classes, ${counts.attribute_type.count} attributes, ${details.reduce((sum: number, each: { columns: unknown[] }) => sum + each.columns.length, 0)} columns`;
});

await check("the overview and the cautions of each reader", async () => {
  const told: string[] = [];
  for (const [who, signIn] of [
    ["the administrator", admin],
    ["the reader", reader],
    ["nobody", ANONYMOUS],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const opened = await open(port, { ...signIn, ...(who === "nobody" ? {} : { database: base }) });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { version: named, uptime, activeConnections, metrics } = await opened.overview();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const cautions = await opened.check();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await opened.close();
    const figures = metrics.map(({ id }: { id: string }) => id).join(" ");
    told.push(
      `\n          ${who}: ${named}, up ${uptime}, ${activeConnections} connections, ${figures}; cautions: ${cautions.join(" ") || "none"}`,
    );
  }
  return told.join("");
});

await check("a reader who may not see everything is told so", async () => {
  const opened = await open(port, { ...reader, database: base });
  const told: string[] = [];
  const say = (what: string, page: Page): void =>
    void told.push(`\n          ${what}: ${page.rows.length} of ${page.rowCount ?? "?"}. ${page.notices.join(" ")}`);
  const hidden = await opened.run(`ldapsearch -b ${quoted(`ou=private,${base}`)} -s one 1.1`);
  say("a level with one hidden entry of two", hidden);
  if (!isSamba) {
    equal(hidden.rows.length, 1);
    const alone = await opened.run(`ldapsearch ${quoted("(uid=one)")} 1.1`);
    say("the hidden entry by a filter", alone);
    holds(
      alone.notices.some((notice) => notice.includes("may not read")),
      "nothing was said of what may be hidden",
    );
    const named = await refusal(
      opened.run(`ldapsearch -b ${quoted(`uid=one,ou=private,${base}`)} -s base`).then(({ notices }) => {
        throw new Error(notices.join(" "));
      }),
    );
    told.push(`\n          the hidden entry by its name: ${named}`);
    holds(named.includes("may not"), named);
    equal((await opened.scan(`${base}/ou=private/`)).keys, [`${base}/ou=private/uid=two`]);
  }
  const people = await opened.run(`ldapsearch -b ${quoted(`ou=people,${base}`)} -s one 1.1`);
  say("every person", people);
  if (isOpenLdap) {
    equal(people.rows.length, 500);
    const { notes } = await level(opened, `${base}/ou=people/`);
    told.push(`\n          the level of every person: ${[...notes].join(" ")}`);
    holds(notes.size === 1, "a short level says nothing");
  } else equal(people.rows.length, PEOPLE);
  await opened.close();
  if (bare !== undefined) {
    const short = await open(bare, { ...ANONYMOUS, database: base });
    const some = await short.run(`ldapsearch -b ${quoted(`ou=people,${base}`)} -s one 1.1`);
    say("every person at a server that gives this reader no pages", some);
    equal([some.rows.length, some.notices.length], [0, 1]);
    await short.close();
  }
  return told.join("");
});

// Security: whoever signs in, and however it is asked for, no value of a closed attribute leaves the package.
await check(
  "no attribute with password data is shown, as the administrator and as the one of the configuration",
  async () => {
    const places = [{ ...admin, base }, ...(config === undefined ? [] : [config])];
    const there = new Map<string, string[]>();
    let sources = 0;
    for (const place of places) {
      // oxlint-disable-next-line no-await-in-loop -- one place after another.
      const other = await openWriter(port, place.user, place.password);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const entries = (await other.read(place.base, place.base === base)).filter(({ attributes }) =>
        [...attributes.keys()].some(isClosed),
      );
      other.close();
      for (const { attributes } of entries) {
        for (const [name, values] of attributes) {
          if (isClosed(name))
            there.set(name, [...(there.get(name) ?? []), ...values.map((value) => value.toString("latin1"))]);
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const opened = await open(port, { user: place.user, password: place.password, database: place.base });
      const classes = new Set(entries.flatMap(({ attributes }) => (attributes.get("objectClass") ?? []).map(String)));
      for (const asked of ["", "'*'", "'+'", "'*' '+'", [...classes].map((name) => `@${name}`).join(" ")]) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const page = await opened.run(`ldapsearch -b ${quoted(place.base)} ${asked}`);
        equal(page.columns.filter(isClosed), [], asked);
      }
      for (const { dn } of entries.slice(0, 200)) {
        const key_ = dn.toLowerCase() === place.base.toLowerCase() ? place.base : undefined;
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await opened.source(key_ ?? keyOf(dn, place.base));
        sources += 1;
      }
      for (const name of there.keys()) {
        for (const text of [`ldapsearch ${name}`, `ldapsearch ${quoted(`(${name}=*)`)}`]) {
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const said = await refusal(opened.run(text));
          holds(said.endsWith("Nothing was sent."), `${text}: ${said}`);
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await opened.close();
    }
    holds(isSamba || there.size > 0, "the server showed no such attribute to another client, so nothing was proved");
    const all = seen.join("\n");
    for (const [name, values] of there) {
      for (const value of values.filter(({ length }) => length > 5)) {
        const forms = [value, Buffer.from(value, "latin1").toString("base64"), JSON.stringify(value).slice(1, -1)];
        holds(!forms.some((form) => all.includes(form)), `a value of ${name} was shown`);
      }
    }
    const hashes = before.flatMap(({ attributes }) => attributes.get("description") ?? []).map(String);
    equal(hashes.filter((each) => each.startsWith("{SSHA}")).length, 1);
    holds(!hashes.some((each) => all.includes(each)), "a hash in an open attribute was shown");
    return `${[...there.keys()].toSorted().join(", ") || "none was there for another client either"}; ${sources} sources`;
  },
);

/** The key of `dn`, which stands below `above`. */
function keyOf(dn: string, above: string): string {
  const parts: string[] = [];
  let rest = dn;
  while (rest.toLowerCase() !== above.toLowerCase() && rest !== "") {
    const parent = parentOf(rest);
    parts.unshift(rest.slice(0, rest.length - parent.length - 1).replaceAll("/", "\\2f"));
    rest = parent;
  }
  return [above, ...parts].join("/");
}

await check("a run that is stopped ends at once, and a connection that is cut is told and dialled again", async () => {
  const slow = await relay(port, 150);
  const opened = await open(slow.port, { ...admin, database: base });
  const text = `ldapsearch -b ${quoted(`ou=people,${base}`)} '*' '+'`;
  const running = refusal(opened.run(text, undefined, "one"));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const started = performance.now();
  equal(await opened.cancel("one"), { cancelled: true });
  equal(await running, "The run was stopped.");
  const ms = Math.round(performance.now() - started);
  equal((await opened.run(`ldapsearch -s base 1.1`)).rows.length, 1);
  const first = await opened.run(text, { limit: 50, offset: 0 });
  equal(first.rows.length, 50);
  slow.cut();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const next = await refusal(opened.run(text, { limit: 50, offset: 100 }));
  const again = (await opened.run(`ldapsearch -s base 1.1`)).rows.length;
  await opened.close();
  await new Promise((resolve) => setTimeout(resolve, 400));
  equal([again, slow.open], [1, 0]);
  slow.close();
  return `stopped after ${ms} ms; a later page of a cut connection: ${next}`;
});

if (large > 0 && !isSamba) {
  await check(`a level of ${large} entries with 100 ms to the server and back`, async () => {
    const far = await relay(port, 50);
    const opened = await open(far.port, { ...admin, database: base });
    const timed = async <T>(work: () => Promise<T>): Promise<readonly [T, number]> => {
      const started = performance.now();
      return [await work(), Math.round(performance.now() - started)];
    };
    const memory = held();
    const [first, opening_] = await timed(() => opened.scan(`${base}/ou=large/`, "0", 200));
    const [{ keys, notes }, paging] = await timed(() => level(opened, `${base}/ou=large/`, 200));
    const [typed, filtering] = await timed(() => opened.scan(`${base}/ou=large/uid=l0999`, "0", 200));
    const [rows, reading] = await timed(() => opened.run(`ldapsearch -b ${quoted(`ou=large,${base}`)} -s one cn`));
    await opened.close();
    far.close();
    equal([first.keys.length, keys.length, typed.keys.length, rows.rows.length], [200, 10_000, 100, 100_000]);
    return `opened in ${opening_} ms, ${keys.length} keys over their pages in ${paging} ms (${[...notes].join(" ")}), typed in ${filtering} ms, ${rows.rows.length} rows in ${reading} ms (${rows.notices.join(" ")}), memory ${memory} to ${held()} MiB`;
  });

  for (const [name, text] of [
    ["an entry of 60,000 members", `-b ${quoted(`cn=members,${base}`)} -s base`],
    ["an entry with a picture of 5 MB", `-b ${quoted(`uid=photo,${base}`)} -s base`],
    ["an entry of 1,200 attributes", `-b ${quoted(`uid=wide,${base}`)} -s base`],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one check after another.
    await check(name, async () => {
      const opened = await open(port, { ...admin, database: base });
      const memory = held();
      const started = performance.now();
      const page = await opened.run(`ldapsearch ${text}`);
      const ms = Math.round(performance.now() - started);
      const dn = names(page)[0] ?? "";
      const begun = performance.now();
      const [part] = (await opened.source(keyOf(dn, base))).parts;
      const sourceMs = Math.round(performance.now() - begun);
      await opened.close();
      const cells = Object.values(page.rows[0] ?? {}).map((cell) => (Array.isArray(cell) ? cell.length : 1));
      return `${page.columns.length} columns, at most ${Math.max(...cells)} values in a cell, ${ms} ms: ${page.notices.join(" ")} Source: ${part.text.length} characters${part.truncated === undefined ? "" : ", cut"}, ${sourceMs} ms. Memory ${memory} to ${held()} MiB`;
    });
  }
}

await session.close();
await new Promise((resolve) => setTimeout(resolve, 100));
await check("everything that was read is as it was before", async () => {
  const own = linesOf(before.filter((entry) => !isChanged(entry)));
  const after = linesOf((await readModel()).filter((entry) => !isChanged(entry)));
  const wrong = after.findIndex((line, at) => line !== own[at]);
  if (wrong !== -1) equal(after[wrong], own[wrong]);
  equal(after.length, own.length);
  return `${own.length} entries`;
});
await check("no password of the run is in an answer, nothing is unhandled and no connection is left", async () => {
  const all = seen.join("\n");
  const secrets = [admin, reader, ...(config === undefined ? [] : [config])].map(({ password }) => password);
  for (const secret of [...secrets, `${word}-`]) holds(!all.includes(secret), "a password was shown");
  equal([unhandled.length, counted.open], [0, 0]);
  return `${seen.length} answers, ${Math.round(all.length / MIB)} MiB; ${counted.dialled} connections for the searches`;
});
writer.close();
counted.close();
finish();
