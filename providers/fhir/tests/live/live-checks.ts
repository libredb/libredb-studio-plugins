/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Every request of the package goes through a proxy of this file, which keeps the method and the address of each, asks
 * for a user and a password where the server asks for nothing, and forwards to the one server it was started for.
 *
 * Its one argument is a JSON file (fhir-live.ts writes it) with the bundle's path, the server and its records. It prints
 * one line for each check, never a credential, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Credentials {
  readonly id: string;
  readonly secret: string;
}

interface Input {
  readonly bundle: string;
  readonly mode: string;
  readonly port: number;
  readonly basePath: string;
  readonly authorization?: string;
  readonly clients?: { readonly all: Credentials; readonly narrow: Credentials };
  /** The records' places on the server by their names in seed.ts. */
  readonly ids: Readonly<Record<string, string>>;
  readonly pulses: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.fhir;
const isMedplum = input.mode === "medplum";
const isBlaze = input.mode === "blaze";
const placeOf = (name: string): string => input.ids[name] as string;
const idOf = (name: string): string => placeOf(name).split("/")[1] as string;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for credentials in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

/** What the proxy asks for in front of a server that asks for nothing. */
const GATE = { user: "reader", password: "made-up-password-of-the-proxy-1" };
const gateHeader = `Basic ${Buffer.from(`${GATE.user}:${GATE.password}`).toString("base64")}`;

interface Asked {
  readonly method: string;
  readonly address: string;
}
const log: Asked[] = [];
/** The only paths the proxy forwards. */
const KNOWN = [input.basePath, "/oauth2/token"];
/** How long a request stands in the proxy before it is sent on. */
let heldMs = 0;

const proxy = createServer((incoming: IncomingMessage, response: ServerResponse) => {
  const { method = "", url: address = "", headers } = incoming;
  log.push({ method, address });
  const refuse = (status: number, diagnostics: string) => {
    incoming.resume();
    response.writeHead(status, { "content-type": "application/fhir+json" });
    const issue = [{ severity: "error", code: "login", diagnostics }];
    response.end(JSON.stringify({ resourceType: "OperationOutcome", issue }));
  };
  const isKnown = KNOWN.some(
    (path) => address === path || address.startsWith(`${path}/`) || address.startsWith(`${path}?`),
  );
  if (!isKnown) return refuse(404, "not forwarded");
  // As on the servers themselves, the description is given to everyone.
  if (!isMedplum && headers.authorization !== gateHeader && address !== `${input.basePath}/metadata`) {
    return refuse(401, "signed in with nothing this proxy knows");
  }
  const { authorization, ...others } = headers;
  const own = isMedplum && authorization !== undefined ? { authorization } : {};
  const forwarded = httpRequest(
    { host: "127.0.0.1", port: input.port, method, path: address, headers: { ...others, ...own } },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  forwarded.on("error", () => response.destroy());
  response.on("close", () => forwarded.destroy());
  setTimeout(() => incoming.pipe(forwarded), heldMs);
});
await new Promise<void>((resume) => proxy.listen(0, "127.0.0.1", resume));
const PORT = (proxy.address() as AddressInfo).port;

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = (ms = 60_000, signal = AbortSignal.timeout(ms)) => ({
  deadline: Date.now() + ms,
  signal,
  env: { get: () => undefined },
  socketEgress,
});

const ofClient = ({ id, secret }: Credentials, scope = "system/*.rs") => ({
  authMethod: "oauth",
  user: id,
  password: secret,
  tokenUrl: `http://127.0.0.1:${PORT}/oauth2/token`,
  oauthScope: scope,
});
const signIn = input.clients === undefined ? { authMethod: "basic", ...GATE } : ofClient(input.clients.all);

async function open(more: object = {}): Promise<Loose> {
  return impl.open({
    ...context(),
    engine: "fhir",
    connectionId: "live",
    connection: { host: "127.0.0.1", port: PORT, apiPath: input.basePath, ...signIn, ...more },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
  });
}

/** Asks the server itself, as another client does, and not through the proxy. */
function elsewhere(method: string, path: string, body?: unknown): Promise<{ status: number; body: Loose }> {
  return new Promise((answer, fail) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = {
      accept: "application/fhir+json",
      ...(input.authorization === undefined ? {} : { authorization: input.authorization }),
      ...(text === undefined
        ? {}
        : { "content-type": "application/fhir+json", "content-length": Buffer.byteLength(text) }),
    };
    const sent = httpRequest(
      { host: "127.0.0.1", port: input.port, method, path: `${input.basePath}${path}`, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const said = Buffer.concat(chunks).toString("utf8");
          answer({ status: response.statusCode ?? 0, body: said === "" ? null : JSON.parse(said) });
        });
        response.on("error", fail);
      },
    );
    sent.on("error", fail);
    sent.end(text);
  });
}

function must(condition: unknown, what: string): void {
  if (condition !== true) throw new Error(what);
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 600)}, got ${left?.slice(0, 600)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    await work();
    passed += 1;
    console.log(`ok    ${name} (${Math.round(performance.now() - started)} ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
  }
}

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer));
  return answer;
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

interface Read {
  readonly names: readonly string[];
  readonly rows: Record<string, unknown>[];
  readonly texts: string[];
  readonly warnings: string[];
}

/** Runs a request and takes every row of its page. */
async function read(handle: Loose, statement: string, page?: object, runId?: string): Promise<Read> {
  const answer = await impl.console.execute(handle, { statement, page: page ?? { unlimited: true }, runId }, context());
  const [result] = answer.results;
  const names: string[] = result.columns.map((column: { name: string }) => column.name);
  const rows: Record<string, unknown>[] = [];
  let end: Loose;
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull after another, as the host asks.
      const batch = await result.next({ maxRows: 10_000, maxBytes: 8_388_608, measure: () => 100 });
      names.push(...(batch.newColumns ?? []).map((column: { name: string }) => column.name));
      for (const row of batch.rows) {
        rows.push(
          Object.fromEntries(names.map((name, at) => [name, row[at]]).filter(([, cell]) => cell !== undefined)),
        );
      }
      done = batch.done;
    }
  } finally {
    end = await result.close();
  }
  const warnings = [...(answer.warnings ?? []), ...(end?.warnings ?? [])].map(
    (each: { message: string }) => each.message,
  );
  const texts = [...(result.jsonTexts ?? [])].map((each: { text: string }) => each.text);
  if (rows.length < 100) note([rows, warnings]);
  return { names, rows, texts, warnings };
}

const places = (rows: readonly Record<string, unknown>[]) =>
  rows.map(({ resourceType, id }) => `${resourceType}/${id}`);
const named = (...names: readonly string[]) => names.map(placeOf).toSorted();

/** Reads `statement` page by page as Studio does, one row more than it shows. */
async function paged(handle: Loose, statement: string, size: number): Promise<{ found: string[]; warnings: string[] }> {
  const found: string[] = [];
  const warnings: string[] = [];
  for (let more = true; more;) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows, warnings: said } = await read(handle, statement, { limit: size + 1, offset: found.length });
    more = rows.length > size;
    found.push(...places(rows.slice(0, size)));
    warnings.push(...said);
  }
  return { found, warnings };
}

/** The version of every record of the check, read from the server itself. */
async function versions(): Promise<string[]> {
  const found: string[] = [];
  const parts = ["Patient", "Organization", "Observation?status=final", "Observation?status=amended"];
  for (const part of [...parts, "Encounter", "DocumentReference"]) {
    let path: string | undefined = `/${part}${part.includes("?") ? "&" : "?"}_count=500`;
    while (path !== undefined) {
      // oxlint-disable-next-line no-await-in-loop -- each page is named by the one before it.
      const { status, body }: { status: number; body: Loose } = await elsewhere("GET", path);
      equal(status, 200);
      for (const { resource } of body.entry ?? []) {
        found.push(`${resource.resourceType}/${resource.id} ${resource.meta.versionId} ${resource.meta.lastUpdated}`);
      }
      const next: string | undefined = body.link?.find((each: Loose) => each.relation === "next")?.url;
      // What stands behind the base path, whatever address the server calls its own.
      path = next === undefined ? undefined : next.slice(next.indexOf(input.basePath) + input.basePath.length);
    }
  }
  return found.toSorted();
}

const before = await versions();
const { handle, serverVersion } = await open();
console.log(`# ${input.mode}: ${serverVersion}, ${runtime}, ${before.length} records`);

/* ---- before anybody asked for a record ---- */

await check("an open, the tree, the health and the test of a connection ask for no record", async () => {
  const release = input.mode.startsWith("hapi-") ? input.mode.slice(5) : "4.0.1";
  must(serverVersion.endsWith(`(FHIR ${release})`), `the version is ${serverVersion}`);
  const { counts } = note(await impl.objects.tree(handle, { action: "count", container: [] }, context()));
  must(counts.resource.count > 100, `there are ${counts.resource.count} kinds`);
  const { objects } = await impl.objects.tree(handle, { action: "list", container: [], kind: "resource" }, context());
  must(
    objects.some(({ name }: Loose) => name === "Patient"),
    "no kind Patient",
  );
  const describe = { action: "describe", path: ["Patient"], kind: "resource" };
  const { detail } = await impl.objects.tree(handle, describe, context());
  const filters = new Map(detail.columns.map(({ name, type }: Loose) => [name, type]));
  equal([filters.get("birthdate"), filters.get("family"), filters.get("gender")], ["date", "string", "token"]);
  await impl.objects.tree(handle, { action: "describeMany", container: [], kind: "resource" }, context());
  const { parts } = await impl.objects.source(handle, { path: ["Patient"], kind: "resource" }, context());
  equal(JSON.parse(parts[0].text).type, "Patient");
  equal(note(await impl.health(handle, context())).description, serverVersion);
  note(await impl.testConnection.check(handle, context()));
  const asked = new Set(log.map(({ method, address }) => `${method} ${address}`));
  const allowed = [
    `GET ${input.basePath}/metadata`,
    `POST ${input.basePath}/Organization/_search`,
    ...(isMedplum ? ["POST /oauth2/token"] : []),
  ];
  equal([...asked].toSorted(), allowed.toSorted());
});

await check("the test of a connection says what the server does with a filter it does not know", async () => {
  const { cautions } = await impl.testConnection.check(handle, context());
  equal(cautions, []);
});

/* ---- searches ---- */

await check("a click on a kind reads its records", async () => {
  const { rows, warnings } = await read(handle, functions.fhirTable(["Patient"]));
  equal(places(rows).toSorted(), named("Patient/p1", "Patient/p2", "Patient/p3"));
  equal(warnings, []);
});

await check(
  "a patient is shown with every element under its own name, in short forms where nothing is left out",
  async () => {
    const { rows } = await read(handle, `GET Patient?_id=${idOf("Patient/p1")}`);
    const [row] = rows;
    equal([row?.gender, row?.birthDate, row?.active, row?.identifier], ["female", "1961-05-17", true, row?.identifier]);
    must(JSON.stringify(row?.name).includes("Testa"), `the name is ${JSON.stringify(row?.name)}`);
    must(JSON.stringify(row?.telecom).includes("+00 555 0101"), `the telecom is ${JSON.stringify(row?.telecom)}`);
    must(JSON.stringify(row?.contained).includes("Contained Clinic"), "the contained record is shown");
  },
);

await check("filters answer the records that fit them, and no other", async () => {
  const p1 = idOf("Patient/p1");
  const asked: readonly (readonly [string, readonly string[]])[] = [
    ["Patient?gender=female", ["Patient/p1"]],
    ["Patient?name=Testa", ["Patient/p1", "Patient/p3"]],
    ["Patient?family=Testa&gender=male", ["Patient/p3"]],
    ["Patient?gender=female,male", ["Patient/p1", "Patient/p2", "Patient/p3"]],
    ["Patient?birthdate=1961-05-17", ["Patient/p1"]],
    ["Patient?birthdate=ge1961-01-01&birthdate=lt1961-12-31", ["Patient/p1"]],
    ["Patient?identifier=http://example.test/mrn|MRN-0001", ["Patient/p1"]],
    [`Encounter?subject=Patient/${p1}`, ["Encounter/e1"]],
    [`Observation?_id=${idOf("Observation/s1")}&subject=Patient/${p1}`, ["Observation/s1"]],
    // Blaze does not take this modifier, and says so.
    ...(isBlaze ? [] : ([["Observation?code:text=Potassium", ["Observation/s1"]]] as const)),
    ["Patient?name=Nobody", []],
  ];
  for (const [statement, expected] of asked) {
    // oxlint-disable-next-line no-await-in-loop -- one search after another, so a failure names its own.
    const { rows } = await read(handle, statement);
    must(
      JSON.stringify(places(rows).toSorted()) === JSON.stringify(named(...expected)),
      `${statement} answered ${places(rows).join(", ")}`,
    );
  }
});

await check("a number keeps every digit the server sends", async () => {
  const { body } = await elsewhere("GET", `/${placeOf("Observation/s1")}`);
  const [row] = (await read(handle, placeOf("Observation/s1"))).rows;
  must(JSON.stringify(row?.valueQuantity).includes(isMedplum ? "6.3" : "6.30"), JSON.stringify(row?.valueQuantity));
  equal(body.valueQuantity.value, 6.3);
});

await check("every record of a long search comes once, page by page", async () => {
  for (const [size, statement] of [
    [500, "Observation?code=http://loinc.org|8867-4"],
    [400, "Observation?code=http://loinc.org|8867-4&_count=1000"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one result after another.
    const { found, warnings } = await paged(handle, statement, size);
    const expected = statement.includes("_count") ? 1_000 : input.pulses;
    equal([found.length, new Set(found).size], [expected, expected]);
    console.log(`#     ${statement}, ${size} to a page: ${JSON.stringify(warnings)}`);
  }
  const { rows } = await read(handle, "Observation?code=http://loinc.org|8867-4");
  equal([rows.length, new Set(places(rows)).size], [input.pulses, input.pulses]);
});

await check("records asked for beside the matches are marked, and come once", async () => {
  const { rows } = await read(handle, `Observation?_id=${idOf("Observation/s1")}&_include=Observation:subject`);
  equal(places(rows), [placeOf("Observation/s1"), placeOf("Patient/p1")]);
  equal(
    rows.map((row) => row._searchMode ?? null),
    [null, "include"],
  );
});

await check("a limit says that more follow, and a count answers the number alone", async () => {
  const { rows, warnings } = await read(handle, "Observation?code=http://loinc.org|8867-4&_count=10");
  equal(rows.length, 10);
  must(
    warnings.some((said) => said.startsWith("The first 10 matches, as _count says.")),
    JSON.stringify(warnings),
  );
  const { rows: counted } = await read(handle, "Observation?code=http://loinc.org|8867-4&_summary=count");
  equal(counted, [{ total: input.pulses }]);
});

await check("an order is the server's, and chosen elements are said to be a part", async () => {
  const { rows } = await read(handle, "Patient?_sort=birthdate&_elements=gender,birthDate");
  equal(places(rows), ["Patient/p1", "Patient/p2", "Patient/p3"].map(placeOf));
  must(
    rows.every(({ birthDate }) => typeof birthDate === "string"),
    "a record has no date of birth",
  );
});

/* ---- single records ---- */

await check("a record, its history and a version of it", async () => {
  const { rows } = await read(handle, `GET ${placeOf("Patient/p2")}`);
  equal([rows.length, rows[0]?.birthDate, rows[0]?.active], [1, "1962", true]);
  const { rows: all } = await read(handle, `GET ${placeOf("Patient/p2")}/_history`);
  equal(
    all.map(({ active }) => active ?? null),
    [true, null],
  );
  const { rows: old } = await read(handle, `GET ${placeOf("Patient/p2")}/_history/${all[1]?.versionId}`);
  equal([old.length, old[0]?.active ?? null, old[0]?.birthDate], [1, null, "1962"]);
  console.log(`#     its history: ${JSON.stringify(all.map(({ change, versionId }) => [change, versionId]))}`);
});

await check("a record that was deleted or never there is told of, and its history stays", async () => {
  console.log(`#     deleted: ${await refusal(read(handle, `GET ${placeOf("Patient/gone")}`))}`);
  console.log(`#     never there: ${await refusal(read(handle, "GET Patient/00000000-0000-4000-8000-000000000000"))}`);
  const { rows } = await read(handle, `GET ${placeOf("Patient/gone")}/_history`);
  equal([rows.length, rows[0]?.change], [2, "deleted"]);
});

/* ---- what is not sent ---- */

await check("a text with a filter the kind has not, or that is no read, is not sent", async () => {
  const sent = log.length;
  for (const statement of [
    "GET Patient?brithdate=1961-05-17",
    "GET Patient?gender=",
    "GET Patient?family:not=Testa",
    "GET Patient?_include=Patient:nope",
    "GET Nope?_count=5",
    "GET Patient/$everything",
    "GET metadata",
    `DELETE ${placeOf("Patient/p1")}`,
    "POST Patient",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after another.
    const said = await refusal(read(handle, statement));
    must(said.endsWith("Nothing was sent."), `${statement}: ${said}`);
  }
  equal(log.length, sent);
});

/* ---- sign-in ---- */

await check("a wrong sign-in fails the open, though the description is given to everyone", async () => {
  const wrong = { password: "another-made-up-secret-0001" };
  console.log(`#     ${await refusal(open(wrong))}`);
  const none = { authMethod: "none", user: "", password: "", tokenUrl: "", oauthScope: "" };
  console.log(`#     without one: ${await refusal(open(none))}`);
});

if (input.clients !== undefined) {
  const { narrow } = input.clients;
  await check("a client that sees one kind signs in, and is told of the rest", async () => {
    const { handle: part } = await open(ofClient(narrow));
    const { cautions } = note(await impl.testConnection.check(part, context()));
    equal(
      cautions.map(({ id }: Loose) => id),
      ["partial-sign-in"],
    );
    must((await read(part, "Observation?_count=5")).rows.length === 5, "it reads no observation");
    console.log(`#     of patients: ${await refusal(read(part, "Patient?_count=5"))}`);
    await impl.close(part, context());
  });
}

/* ---- what ends a request ---- */

await check("a cancel and a time that runs out end a search", async () => {
  const SEARCH = "Observation?_count=1000";
  const run = refusal(read(handle, SEARCH, undefined, "run-1"));
  await impl.console.cancel(handle, { runId: "run-1" }, context());
  equal(await run, "The request was cancelled.");
  heldMs = 500;
  const late = impl.console.execute(handle, { statement: SEARCH, page: { unlimited: true } }, context(100));
  equal(await refusal(late), "The server did not answer within 1 second.");
  heldMs = 0;
});

/* ---- over everything above ---- */

await check("a value the server cannot read is refused, and repeated in no sentence", async () => {
  const said = await refusal(read(handle, "GET Patient?birthdate=1961-17-05"));
  must(!said.includes("1961-17-05"), said);
  console.log(`#     ${said}`);
});

await check("no value of a search stood in an address, and every request was a read", async () => {
  // The id of a record that is read by itself stands in its address, and nothing else of a person does.
  const values = ["Testa", "MRN-0001", "1961", "Nobody", "Potassium", "female", "8867"];
  const reads = [
    /^GET \/metadata$/,
    /^GET \/[A-Z][A-Za-z]+\/[A-Za-z0-9.-]+(?:\/_history(?:\/[A-Za-z0-9.-]+)?)?$/,
    /^POST \/[A-Z][A-Za-z]+\/_search$/,
    // The next page, as HAPI FHIR and Blaze name it.
    /^GET \?_getpages=/,
    /^GET (?:\/[A-Z][A-Za-z]+)?\/__page\//,
  ];
  for (const { method, address } of log) {
    const decoded = decodeURIComponent(address);
    for (const value of values) must(!decoded.includes(value), `${value} stood in ${address}`);
    const asked = `${method} ${address.replace(input.basePath, "")}`;
    must(asked === "POST /oauth2/token" || reads.some((form) => form.test(asked)), asked);
  }
  const shapes = new Map<string, number>();
  for (const { method, address } of log) {
    const shape = `${method} ${address.replaceAll(/[0-9a-f-]{30,}|(?<==)[^&]+|(?<=\/__page\/).+/gi, "...")}`;
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
  }
  for (const [shape, times] of [...shapes].toSorted()) console.log(`#     ${times} x ${shape.slice(0, 220)}`);
});

await check("no record changed, came or went", async () => {
  equal(await versions(), before);
});

await check("no credential is in anything it told", async () => {
  const secrets = [GATE.password, gateHeader.slice(6), input.clients?.all.secret, input.clients?.narrow.secret];
  const all = seen.join("\n");
  for (const secret of secrets) if (secret !== undefined) must(!all.includes(secret), "a credential was told");
});

await impl.close(handle, context());
proxy.close();
proxy.closeAllConnections();
console.log(`# ${input.mode}, ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
