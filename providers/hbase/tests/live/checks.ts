/** The live check's own checks against the server of one release (stack.ts), over the data that seed.ts planted. */
import type { ColumnName, Range } from "../../src/command";
import { inOrder, type StoredCell } from "../helpers/hbase-server";
import { expectedOf, hostileCells, numbers, readingOf, textOfCell } from "../helpers/model";
import { check, close, context, equal, finish, impl, type Loose, open, pause, readInput, refusal } from "./harness";
import { type Read, relay, run, runtime, unhandled } from "./harness";
import { LARGE, MANY, MODEL_SEED, nameOf, PLACES, SPLITS, WIDE } from "./seed";
import { serverAt } from "./server";
import type { Stack } from "./stack";

const input = readInput<Stack>();
const { version, port, tlsPort, readOnlyPort } = input;
const server = serverAt(port);
const verify = { mode: "verify-full", caCert: input.ca };
const range = (count: number) => Array.from({ length: count }, (_, at) => at);
/** The rows this run writes begin with this, since the other runtime wrote into the same table before. */
const OWN = process.versions.bun === undefined ? "node" : "bun";
const NOT_READ =
  "The server could not read this table. It may be disabled, or one of its regions may not be served right now.";

/** `bytes` as a text of the editor, each one written out. */
const written = (bytes: Buffer): string =>
  `"${[...bytes].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("")}"`;
const nameOfColumn = ({ family, qualifier }: ColumnName): Buffer =>
  qualifier === undefined ? family : Buffer.concat([family, Buffer.from(":"), qualifier]);

/** The bytes of a row or a column that is shown as `text`. */
function bytesOf(text: string, quoted: boolean): Buffer {
  if (!quoted) return Buffer.from(text, "utf8");
  const inner = text
    .slice(1, -1)
    .replaceAll(/\\(?:x([\dA-F]{2})|(.))/g, (_, hex?: string, one?: string) =>
      hex === undefined ? (one as string) : String.fromCharCode(Number.parseInt(hex, 16)),
    );
  return Buffer.from(inner, "latin1");
}
/** A row of the grid as the cell it shows, in the words of the model. */
function told({ row, column, timestamp, escaped }: Record<string, Loose>): string {
  const parts = String(escaped ?? "").split(", ");
  const name = bytesOf(column, parts.includes("column"));
  const colon = name.indexOf(0x3a);
  const [family, qualifier] = [name.subarray(0, colon), name.subarray(colon + 1)];
  return textOfCell({ row: bytesOf(row, parts.includes("row")), family, qualifier, timestamp });
}

console.log(`HBase ${version} under ${runtime}`);

await check("a server is opened in the clear and over TLS, and each wrong port and certificate is told", async () => {
  for (const [at, tls] of [
    [port, undefined],
    [tlsPort, verify],
    [tlsPort, { ...verify, mode: "verify-ca" }],
    [tlsPort, { mode: "require" }],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const handle = await open(at, {}, tls === undefined ? {} : { tls });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(handle, "get 'shop:orders', 's1'")).rows.length, 1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await close(handle);
  }
  return [
    await refusal(open(port, {}, { tls: verify })),
    await refusal(open(tlsPort)),
    await refusal(open(tlsPort, {}, { tls: { ...verify, caCert: input.otherCa } })),
  ].join(" | ");
});

const editor = await open(port);

await check("400 readings of a table of hostile keys answer what a plain read of it holds", async () => {
  const random = numbers(MODEL_SEED);
  const cells = hostileCells(random, 400);
  equal((await server.cells("model")).map(textOfCell), cells.map(textOfCell));
  let answered = 0;
  for (const at of range(400)) {
    const reading = readingOf(random, cells);
    const statement = scanOf(reading);
    const expected = expectedOf(reading, cells).map(textOfCell);
    const rows: string[] = [];
    let whole: Read | undefined;
    if (at % 4 === 0) {
      const limit = random.one([5, 40, 500]);
      for (let offset = 0; offset === rows.length; offset += limit) {
        // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
        rows.push(...(await run(editor, statement, { page: { limit, offset } })).rows.map(told));
      }
    } else {
      // oxlint-disable-next-line no-await-in-loop -- one reading after another.
      whole = await run(editor, statement);
      rows.push(...whole.rows.map(told));
    }
    if (JSON.stringify(rows) !== JSON.stringify(expected)) {
      throw new Error(`${statement} answered ${rows.length} cells, not ${expected.length}`);
    }
    if (whole !== undefined) equal(whole.rowCount, expected.length);
    answered += rows.length;
  }
  return `${answered} cells of a table of ${cells.length}`;
});

function scanOf({ start, stop, columns, versions, time, most }: Range): string {
  const options = [
    `STARTROW => ${written(start)}`,
    `VERSIONS => ${versions}`,
    ...(stop === undefined ? [] : [`STOPROW => ${written(stop)}`]),
    ...(columns.length === 0 ? [] : [`COLUMNS => [${columns.map((each) => written(nameOfColumn(each))).join(", ")}]`]),
    ...(time === undefined ? [] : [`TIMERANGE => [${time.join(", ")}]`]),
    ...(most === undefined ? [] : [`LIMIT => ${most}`]),
  ];
  return `scan 'model', {${options.join(", ")}}`;
}

/** A long text with bytes behind it that are none. */
const longKey = (length: number, tail: readonly number[]) =>
  Buffer.concat([Buffer.alloc(length, "a"), Buffer.from(tail)]);
/** Keys that differ by little, or that mean something in an address, a filter or a text. */
const KEYS = [
  ..."\0|\0\0|\xff|\xff\xff|\xfe|/|//|a/b|*|a*|a|ab|,|a,b|%|%2F|%00|?|a?b|#|&|=|+| |a |;|'|''|\"|\\|\\x00|:|.|..".split(
    "|",
  ),
]
  .map((key) => Buffer.from(key, "latin1"))
  .concat([Buffer.from("é"), Buffer.from("\u{1F600}"), Buffer.from("\u{1F600}a")])
  // In an address these three are written as other places of the server are.
  .concat(["regions", "multiget", "multigetAAAA"].map((word) => Buffer.from(word, "base64url")))
  .concat([95, 1_200, 1_800].flatMap((length) => [[0xff], [0xff, 1]].map((tail) => longKey(length, tail))))
  .sort(Buffer.compare);
const hex = (keys: readonly Buffer[]) => keys.map((key) => key.toString("hex"));
const rowsThere = async () => hex([...(await server.cells("keys"))].map(({ row }) => row));

await check(`a command reaches the row it names and none of its ${KEYS.length - 1} neighbours`, async () => {
  for (const [at, key] of KEYS.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    await run(editor, `put 'keys', ${written(key)}, ${written(Buffer.concat([Buffer.from("d:"), key]))}, 'v${at}'`);
  }
  equal(await rowsThere(), hex(KEYS));
  for (const [at, key] of KEYS.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- one read after another.
    const { rows } = await run(editor, `get 'keys', ${written(key)}`);
    equal([rows.length, rows[0]?.value], [1, `v${at}`]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { rows: column } = await run(
      editor,
      `get 'keys', ${written(key)}, ${written(Buffer.concat([Buffer.from("d:"), key]))}`,
    );
    equal(column.length, 1);
  }
  let left = hex(KEYS);
  for (const [at, key] of KEYS.entries()) {
    const column = at % 2 === 0 ? "" : `, ${written(Buffer.concat([Buffer.from("d:"), key]))}`;
    // oxlint-disable-next-line no-await-in-loop -- one deletion after another, and a look at what is left.
    await run(editor, `deleteall 'keys', ${written(key)}${column}`);
    left = left.filter((each) => each !== key.toString("hex"));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal(await rowsThere(), left);
  }
});

await check("each form of a cell is written and read back", async () => {
  await run(editor, `put 'work', '${OWN}', 'd:last', 'x', 9223372036854775806`);
  await run(editor, `put 'work', '${OWN}', 'd:first', 'x', 0`);
  await run(editor, `put 'work', '${OWN}', 'd:', ''`);
  await run(editor, `put 'work', '${OWN}', 'd:bytes', "\\x00\\xff#"`);
  const { rows } = await run(editor, `get 'work', '${OWN}'`);
  equal(
    rows.map(({ column, timestamp, value }) => [
      column,
      typeof timestamp === "number" ? timestamp > 0 : timestamp,
      value,
    ]),
    [
      ["d:", true, ""],
      ["d:bytes", true, '"\\x00\\xFF\\#"'],
      ["d:first", false, "x"],
      ["d:last", "9223372036854775806", "x"],
    ],
  );
  await run(editor, `deleteall 'work', '${OWN}', 'd'`);
  // A deletion hides what is as old as it is or older, and no cell of a later time.
  equal(
    (await run(editor, `get 'work', '${OWN}'`)).rows.map(({ column }) => column),
    ["d:last"],
  );
});

await check("the tree, the source, the panels, health and Test Connection", async () => {
  const tree = (request: object) => impl.objects.tree(editor, request, context());
  const { containers } = await tree({ action: "containers" });
  equal(
    containers.map(({ name }: Loose) => name),
    ["default", "shop", "hbase"],
  );
  const { objects } = await tree({ action: "list", container: ["shop"], kind: "table" });
  equal(
    objects.map(({ name }: Loose) => name),
    ["orders"],
  );
  const { detail } = await tree({ action: "describe", path: ["default", "orders"], kind: "table" });
  equal(
    detail.columns.map(({ name }: Loose) => name),
    ["row", "d", "e", '"d:\\x01"', "d:amount", "d:name", "e:"],
  );
  const { parts } = await impl.objects.source(editor, { path: ["default", "split"], kind: "table" }, context());
  equal(
    JSON.parse(parts[1].text).regions.map(({ startKey }: Loose) => startKey),
    ["", '"\\x00/*"', "abc", "abc!", '"\\x7F"'],
  );
  const { overview } = await impl.monitoring.panel(editor, { panel: "overview" }, context());
  equal([overview.version, overview.tableCount], [version, 11 + PLACES.length]);
  const { tables } = await impl.monitoring.panel(editor, { panel: "tables" }, context());
  equal(tables.length > 0, true);
  equal((await impl.health(editor, context())).description, `HBase ${version}`);
  equal(await impl.testConnection.check(editor, context()), { cautions: [] });
  return JSON.stringify(overview.metrics.map(({ id, value }: Loose) => [id, value]));
});

await check("tables named as other places of the server are written, read, described and emptied", async () => {
  for (const table of PLACES) {
    // oxlint-disable-next-line no-await-in-loop -- one command after another.
    await run(editor, `put '${table}', 'r', 'd:q', '${OWN}'`);
    for (const statement of [`scan '${table}'`, `get '${table}', 'r'`]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { rows } = await run(editor, statement);
      equal([rows.length, rows[0]?.value], [1, OWN]);
    }
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(editor, `describe '${table}'`)).rows[0]?.family, "d");
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { parts } = await impl.objects.source(editor, { path: ["default", table], kind: "table" }, context());
    equal(JSON.parse(parts[1].text).regions.length, 1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await run(editor, `deleteall '${table}', 'r'`);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(editor, `scan '${table}'`)).rows, []);
  }
});

await check("rows of few bytes behind one another are read, each by its key and all page by page", async () => {
  const keys = [[0x80], [0x80, 0], [0x80, 0, 1], [0x80, 0x80], [0x81]].map((key) => Buffer.from(key));
  // The check before this one left the table empty, so the shortest of them is its first row.
  await server.put(
    "version",
    keys.map((row) => ({ row, column: "d:q", value: "1" })),
  );
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- one read after another.
    equal((await run(editor, `get 'version', ${written(key)}`)).rowCount, 1);
  }
  for (let offset = 0; offset < keys.length; offset += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one page after another.
    const { rows } = await run(editor, "scan 'version'", { page: { limit: 1, offset } });
    equal(rows[0]?.row, written(keys[offset] as Buffer));
  }
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- one deletion after another.
    await run(editor, `deleteall 'version', ${written(key)}`);
  }
});

await check("one row whose key is as long as a get takes is read, and a longer one is refused before it", async () => {
  for (const key of [Buffer.alloc(2_500, "k"), Buffer.alloc(2_500, 0xff)]) {
    // oxlint-disable-next-line no-await-in-loop -- one command after another.
    await server.put("keys", [{ row: key, column: "d:q", value: "1" }]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(editor, `get 'keys', ${written(key)}`)).rowCount, 1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await run(editor, `deleteall 'keys', ${written(key)}`);
  }
  return refusal(run(editor, `get 'keys', '${"k".repeat(2_501)}'`));
});

await check("the server's own table keeps an order of its own, and is not read", async () => {
  const cells = await server.cells("hbase:meta");
  const starts = (rows: readonly StoredCell[]) => [
    ...new Set(rows.map(({ row }) => row.toString("latin1")).filter((row) => row.startsWith("split,"))),
  ];
  const inBytes = [...cells].sort(inOrder);
  equal(starts(cells).length, SPLITS.length + 1);
  equal(starts(cells).join() === starts(inBytes).join(), false);
  for (const statement of ["scan 'hbase:meta'", "get 'hbase:meta', 'split'"]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after another.
    equal((await refusal(run(editor, statement))).endsWith("Nothing was sent."), true);
  }
});

await check(`a row of ${WIDE} columns`, async () => {
  const ms = (from: number) => `${Math.round(performance.now() - from)} ms`;
  let from = performance.now();
  equal((await run(editor, "scan 'wide'", { page: { limit: 500, offset: 0 } })).rows.length, 500);
  const paged = ms(from);
  from = performance.now();
  const { rows, rowCount } = await run(editor, "scan 'wide', {LIMIT => 1}");
  equal([rowCount, rows.every(({ column }, at) => column === `d:${nameOf(at)}`)], [WIDE, true]);
  const all = ms(from);
  from = performance.now();
  await impl.objects.tree(editor, { action: "describe", path: ["default", "wide"], kind: "table" }, context());
  return `500 cells in ${paged}, the whole row in ${all}, its table described in ${ms(from)}`;
});

await check(`${MANY} rows are read whole and page by page, each once`, async () => {
  const names = range(MANY).map(nameOf);
  const from = performance.now();
  const { rows, rowCount } = await run(editor, "scan 'many'");
  const took = Math.round(performance.now() - from);
  equal([rowCount, rows.every(({ row }, at) => row === names[at])], [MANY, true]);
  const paged: string[] = [];
  for (let offset = 0; offset < 5_000; offset += 700) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const page = await run(editor, "scan 'many'", { page: { limit: 700, offset } });
    paged.push(...page.rows.map(({ row }) => row));
  }
  equal(paged, names.slice(0, paged.length));
  return `all in ${took} ms`;
});

await check("cells of 9 MiB are read", async () => {
  const { rows, warnings } = await run(editor, "scan 'large'");
  equal(
    rows.map(({ row, value, escaped }) => [row, value.length, escaped]),
    [
      ["a", 9, null],
      ["b", Math.ceil(LARGE / 3) * 4, "value as base64"],
      ["c", LARGE, null],
      ["d", 9, null],
    ],
  );
  equal(warnings.length, 1);
});

await check("a table that is disabled is told, and no write is sent to it", async () => {
  equal(await refusal(run(editor, "scan 'resting'")), NOT_READ);
  const from = performance.now();
  for (const statement of ["put 'resting', 'r', 'd:q', '2'", "deleteall 'resting', 'r'"]) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    equal(await refusal(run(editor, statement)), `${NOT_READ} Nothing was written.`);
  }
  equal(
    await refusal(run(editor, "put 'none', 'r', 'd:q', '2'")),
    "There is no table of this name. Nothing was written.",
  );
  return `both writes were refused in ${Math.round(performance.now() - from)} ms`;
});

await check("a read-only connection, and a server that was started read-only, take no write", async () => {
  await server.put("work", [{ row: "kept", column: "d:q", value: "1" }]);
  const writes = ["put 'work', 'kept', 'd:q', '2'", "deleteall 'work', 'kept'"];
  const guarded = await open(port, {}, { policy: { readOnly: true } });
  const refusing = await open(readOnlyPort);
  equal((await run(refusing, "get 'work', 'kept'")).rows.length, 1);
  for (const statement of writes) {
    // oxlint-disable-next-line no-await-in-loop -- one write after another.
    const told = await refusal(run(guarded, statement));
    equal([told.includes("read-only"), told.endsWith("Nothing was sent.")], [true, true]);
    equal(
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await refusal(run(refusing, statement)),
      "The server refused the write: it was started read-only, or its user may not write here. Nothing was written.",
    );
  }
  equal((await run(guarded, "get 'work', 'kept'")).rows[0]?.value, "1");
  await close(guarded);
  await close(refusing);
});

const ORDERS: Readonly<Record<string, readonly ("cancel" | "abort")[]>> = {
  "cancel alone": ["cancel"],
  "abort then cancel": ["abort", "cancel"],
  "cancel then abort": ["cancel", "abort"],
  "abort alone": ["abort"],
};
const TIMES = 24;
const far = await relay(port, 20);
const slow = await open(far.port);
const farTls = await relay(tlsPort, 20);
const slowTls = await open(farTls.port, {}, { tls: verify });

/** Runs `statement` on `over` and stops it after `ms` in the order of `steps`. */
async function stopped(over: Loose, statement: string, steps: readonly ("cancel" | "abort")[], ms: number) {
  const aborting = new AbortController();
  const work = refusal(run(over, statement, { runId: "stopped", signal: aborting.signal }));
  await pause(ms);
  const from = performance.now();
  for (const step of steps) {
    if (step === "abort") aborting.abort();
    else void impl.console.cancel(over, { runId: "stopped" }, context());
  }
  return { told: await work, took: performance.now() - from };
}
const counted = (all: readonly string[]) =>
  [...new Set(all)].map((each) => `${all.filter((other) => other === each).length} x "${each}"`).join(", ");

for (const [name, steps] of Object.entries(ORDERS)) {
  // oxlint-disable-next-line no-await-in-loop -- one order after another.
  await check(`a read stopped by ${name}, ${TIMES} times`, async () => {
    const all: string[] = [];
    let longest = 0;
    for (const at of range(TIMES)) {
      // oxlint-disable-next-line no-await-in-loop -- one run after another.
      const end = await stopped(slow, "scan 'wide'", steps, at * 5);
      all.push(end.told);
      longest = Math.max(longest, end.took);
    }
    equal([...new Set(all)], ["The request was cancelled."]);
    equal(longest < 150, true);
    return `told after ${longest.toFixed(0)} ms at most`;
  });
  // The three requests of a write take some 45 ms each on a new connection of 20 ms each way, so the stops fall on all.
  for (const kind of ["put", "deleteall"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await check(`a ${kind} stopped by ${name}, ${TIMES} times, is told as it is on the server`, async () => {
      const all: string[] = [];
      for (const at of range(TIMES)) {
        const row = `${OWN}-${kind}-${steps.join("-")}-${at}`;
        // oxlint-disable-next-line no-await-in-loop -- one run after another.
        if (kind === "deleteall") await server.put("work", [{ row, column: "d:q", value: "1" }]);
        const statement = kind === "put" ? `put 'work', '${row}', 'd:q', '1'` : `deleteall 'work', '${row}'`;
        const over = at % 3 === 2 ? slowTls : slow;
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { told: end } = await stopped(over, statement, steps, at * 9);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await pause(80);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const done = (await server.has("work", row)) === (kind === "put");
        if (end.includes("was carried out") || end === "answered") equal([row, done], [row, true]);
        else if (end.endsWith("Nothing was written.")) equal([row, done], [row, false]);
        else throw new Error(`told "${end}", and it was ${done ? "" : "not "}carried out`);
        all.push(end);
      }
      return counted(all);
    });
  }
}

await check(`a write whose connection is cut, ${TIMES} times, is never sent twice nor told as failed`, async () => {
  const all: string[] = [];
  let there = 0;
  for (const at of range(TIMES)) {
    const row = `${OWN}-cut-${at}`;
    const work = refusal(run(slow, `put 'work', '${row}', 'd:q', '1'`));
    // oxlint-disable-next-line no-await-in-loop -- one run after another.
    await pause(at * 9);
    far.cut();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const end = await work;
    all.push(end);
    const { dialled } = far;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await pause(80);
    equal(far.dialled, dialled);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const done = await server.has("work", row);
    if (done) there += 1;
    if (end.endsWith("Nothing was written.")) equal([row, done], [row, false]);
    else if (end === "answered") equal([row, done], [row, true]);
    else equal([row, end.includes("may have been carried out")], [row, true]);
  }
  return `${there} of ${TIMES} are there: ${counted(all)}`;
});
await close(slow);
await close(slowTls);
farTls.close();
far.close();

await check("pages miss nothing and repeat nothing while others write and delete", async () => {
  const stay = range(1_000).map((at) => `${OWN}/${nameOf(at)}`);
  await server.put(
    "work",
    stay.map((row) => ({ row, column: "d:q", value: "stays" })),
  );
  const over = new AbortController();
  let writes = 0;
  const busy = (async () => {
    while (!over.signal.aborted) {
      const row = `${stay[(writes * 379) % 1_000]}x`;
      // oxlint-disable-next-line no-await-in-loop -- one write after another, beside the reads.
      await server.put("work", [{ row, column: "d:q", value: "goes" }]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await server.ask("DELETE", `/default:work/${Buffer.from(row).toString("base64url")}?e=b64url`);
      writes += 2;
    }
  })();
  for (const _ of range(20)) {
    const rows: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = { limit: 100, offset };
      // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
      const read = await run(editor, `scan 'work', {ROWPREFIXFILTER => '${OWN}/'}`, { page });
      rows.push(...read.rows.map(({ row }) => row));
      if (read.rows.length < 100) break;
    }
    equal(
      rows.filter((row) => !row.endsWith("x")),
      stay,
    );
    equal(rows.length, new Set(rows).size);
  }
  over.abort();
  await busy;
  return `beside ${writes} writes`;
});

await check("no promise was left without an answer", async () => {
  await close(editor);
  equal(unhandled.map(String), []);
});
finish();
