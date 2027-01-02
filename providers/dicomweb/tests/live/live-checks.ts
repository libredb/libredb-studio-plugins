/**
 * The live check's own checks: the package's built bundle against a real archive, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Every request of the package goes through a proxy of this file, which keeps the method and the address of each, asks
 * for a user and a password where the archive asks for nothing, and forwards to the one archive it was started for.
 *
 * Its one argument is a JSON file (dicomweb-live.ts writes it) with the bundle's path and the archive. It prints one
 * line for each check, never a credential, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly mode: string;
  readonly port: number;
  readonly basePath: string;
  readonly cap?: number;
  readonly user?: string;
  readonly password?: string;
  readonly client?: { readonly tokenUrl: string; readonly id: string; readonly secret: string };
  /** How many studies the archive holds, and how many instances the series of the last one. */
  readonly studies: number;
  readonly instances: number;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const functions = record.functions.dicomweb;
/** The UID of a study, a series or an instance by its numbers in seed.ts. */
const uid = (...numbers: readonly number[]): string => ["2.25.7000", ...numbers].join(".");

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for credentials in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

/** What is asked for in front of the archive: its own user, or this proxy's where it has none. */
const GATE = { user: input.user ?? "reader", password: input.password ?? "made-up-password-of-the-proxy-1" };
const gateHeader = `Basic ${Buffer.from(`${GATE.user}:${GATE.password}`).toString("base64")}`;

interface Asked {
  readonly method: string;
  readonly address: string;
  readonly length: string | undefined;
}
const log: Asked[] = [];
/** How long a request stands in the proxy before it is sent on. */
let heldMs = 0;
/** How many answers the package left before their end. */
let left = 0;

const proxy = createServer((incoming: IncomingMessage, response: ServerResponse) => {
  const { method = "", url: address = "", headers } = incoming;
  log.push({ method, address, length: headers["content-length"] ?? headers["transfer-encoding"] });
  if (input.client === undefined && headers.authorization !== gateHeader) {
    response.writeHead(401, { "content-type": "text/plain" });
    response.end("signed in with nothing this proxy knows");
    return;
  }
  const { authorization, ...others } = headers;
  const isOpen = input.user === undefined && input.client === undefined;
  const own = isOpen || authorization === undefined ? {} : { authorization };
  const forwarded = httpRequest(
    { host: "127.0.0.1", port: input.port, method, path: address, headers: { ...others, ...own } },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  forwarded.on("error", () => response.destroy());
  response.on("close", () => {
    if (!response.writableFinished) left += 1;
    forwarded.destroy();
  });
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

const signIn =
  input.client === undefined
    ? { authMethod: "basic", ...GATE }
    : {
        authMethod: "oauth",
        user: input.client.id,
        password: input.client.secret,
        tokenUrl: input.client.tokenUrl,
      };

async function open(more: object = {}): Promise<Loose> {
  return impl.open({
    ...context(),
    engine: "dicomweb",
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

const DEEPEST = { instances: "SOPInstanceUID", series: "SeriesInstanceUID", studies: "StudyInstanceUID" } as const;
const uidsOf = (rows: readonly Record<string, unknown>[], level: keyof typeof DEEPEST): string[] =>
  rows.map((row) => String(row[DEEPEST[level]])).toSorted();

/** Reads `statement` page by page as Studio does, one row more than it shows. */
async function paged(handle: Loose, statement: string, size: number): Promise<{ found: string[]; warnings: string[] }> {
  const found: string[] = [];
  const warnings: string[] = [];
  const level = statement.includes("/instances") ? "instances" : "studies";
  for (let more = true; more;) {
    // oxlint-disable-next-line no-await-in-loop -- each page goes on from the one before it.
    const { rows, warnings: said } = await read(handle, statement, { limit: size + 1, offset: found.length });
    more = rows.length > size;
    found.push(...rows.slice(0, size).map((row) => String(row[DEEPEST[level]])));
    warnings.push(...said);
  }
  return { found, warnings };
}

const { handle } = await open();
console.log(`# ${input.mode}, ${runtime}, ${input.studies} studies and one of ${input.instances} instances`);

/* ---- before anybody asked for a study ---- */

await check("an open, the tree, the health and the test of a connection ask for no study", async () => {
  const { counts } = note(await impl.objects.tree(handle, { action: "count", container: [] }, context()));
  equal(counts.level.count, 3);
  await impl.objects.tree(handle, { action: "list", container: [], kind: "level" }, context());
  await impl.objects.tree(handle, { action: "describe", path: ["studies"], kind: "level" }, context());
  await impl.objects.tree(handle, { action: "describeMany", container: [], kind: "level" }, context());
  equal(note(await impl.health(handle, context())).description, "DICOMweb");
  equal(note(await impl.testConnection.check(handle, context())).cautions, []);
  const asked = new Set(log.map(({ method, address }) => `${method} ${address}`));
  equal([...asked], [`GET ${input.basePath}/studies?StudyInstanceUID=2.25.0&limit=1`]);
});

/* ---- searches ---- */

await check("a click on a level reads its rows", async () => {
  const limits = { studies: Math.min(50, input.studies + 1), series: 44, instances: 50 };
  for (const [level, limit] of Object.entries(limits)) {
    // oxlint-disable-next-line no-await-in-loop -- one search after another.
    const { rows } = await read(handle, functions.dicomwebTable([level]));
    equal([level, new Set(uidsOf(rows, level as keyof typeof DEEPEST)).size], [level, limit]);
  }
});

/** The numbers of a study's series or of a series' instances, as their UIDs. */
const all = input.studies + 1;
const CT = "1.2.840.10008.5.1.4.1.1.2";
const MR = "1.2.840.10008.5.1.4.1.1.4";
const studies = (...numbers: readonly number[]) => numbers.map((number) => uid(number));
const eachSeries = (...numbers: readonly number[]) => numbers.flatMap((number) => [uid(number, 1), uid(number, 2)]);

/** Each filter with a value that fits, what has it, and one that fits nothing. A number stands for how many rows. */
const FILTERS: readonly (readonly [path: string, fits: string, expected: readonly string[] | number, other: string])[] =
  [
    ["/studies", "StudyDate=20260115", studies(1), "StudyDate=19000101"],
    ["/studies", "StudyDate=20260101-20260228", studies(1, 2), "StudyDate=19000101-19991231"],
    ["/studies", "PatientSex=F&StudyTime=101500-101600", studies(1, 2), "StudyTime=230000-"],
    ["/studies", "AccessionNumber=ACC0003", studies(3), "AccessionNumber=ACC9999"],
    ["/studies", "ReferringPhysicianName=Referrer*", all, "ReferringPhysicianName=Nobody*"],
    ["/studies", "StudyDescription=CT*", studies(1, 5), "StudyDescription=Nothing*"],
    ["/studies", "PatientName=Testa^B*", studies(5), "PatientName=Nobody*"],
    ["/studies", "PatientName=Müller*", studies(3), "PatientName=Möller*"],
    ["/studies", "PatientName=*山田*", studies(4), "PatientName=*田山*"],
    ["/studies", "PatientID=MR-?", studies(1, 2, 3, 4, 5, 6), "PatientID=MR-"],
    ["/studies", "IssuerOfPatientID=LIBREDB", all, "IssuerOfPatientID=NOBODY"],
    ["/studies", "PatientBirthDate=19630712", studies(1), "PatientBirthDate=19630713"],
    ["/studies", "PatientSex=F", studies(1, 2), "PatientSex=X"],
    ["/studies", `StudyInstanceUID=${uid(1)},${uid(4)}`, studies(1, 4), "StudyInstanceUID=2.25.1"],
    ["/studies", "StudyID=S4", studies(4), "StudyID=S999"],
    ["/studies", "ModalitiesInStudy=MR,SR", studies(4, 5), "ModalitiesInStudy=US"],
    ["/studies", "PatientName=Testa*&PatientSex=M", studies(5), "PatientName=Testa*&PatientSex=X"],
    [
      "/studies",
      "StudyDate=20260115&StudyTime=100000-110000",
      studies(1),
      "StudyDate=20260115&StudyTime=110000-120000",
    ],
    ["/series", "Modality=SR", [uid(5, 2)], "Modality=US"],
    ["/series", "InstitutionName=Made-up*", [uid(7, 1)], "InstitutionName=Nobody*"],
    ["/series", "StationName=STATION1", [uid(7, 1)], "StationName=STATION2"],
    ["/series", "SeriesDescription=Series 2 of CT*", [uid(1, 2), uid(5, 2)], "SeriesDescription=Series 9*"],
    ["/series", "InstitutionalDepartmentName=Radiology", [uid(7, 1)], "InstitutionalDepartmentName=Nowhere"],
    ["/series", "PerformingPhysicianName=Performer*", [uid(7, 1)], "PerformingPhysicianName=Nobody*"],
    ["/series", "BodyPartExamined=KNEE", [uid(7, 1)], "BodyPartExamined=HAND"],
    ["/series", `SeriesInstanceUID=${uid(1, 2)}`, [uid(1, 2)], "SeriesInstanceUID=2.25.1"],
    ["/series", "SeriesNumber=2", [1, 2, 3, 4, 5].map((number) => uid(number, 2)), "SeriesNumber=99"],
    ["/series", "PerformedProcedureStepStartDate=20260620", [uid(7, 1)], "PerformedProcedureStepStartDate=19000101"],
    [
      "/series",
      "PerformedProcedureStepStartTime=080000-090000",
      [uid(7, 1)],
      "PerformedProcedureStepStartTime=230000-",
    ],
    ["/series", "PatientID=MR-4", eachSeries(4), "PatientID=NOBODY"],
    [`/studies/${uid(5)}/series`, "Modality=CT", [uid(5, 1)], "Modality=US"],
    ["/instances", `SOPClassUID=${MR}`, 6, "SOPClassUID=2.25.1"],
    ["/instances", `SOPInstanceUID=${uid(1, 1, 2)}`, [uid(1, 1, 2)], "SOPInstanceUID=2.25.1"],
    ["/instances", "InstanceNumber=3&PatientID=MR-?", 8, "InstanceNumber=99&PatientID=MR-?"],
    [`/studies/${uid(1)}/instances`, `SOPClassUID=${CT}`, 6, `SOPClassUID=${MR}`],
    [`/studies/${uid(1)}/series/${uid(1, 1)}/instances`, "InstanceNumber=2", [uid(1, 1, 2)], "InstanceNumber=99"],
  ];

await check("each filter answers the rows that fit it, and none for a value that nothing has", async () => {
  const told = new Map<string, string[]>();
  for (const [path, fits, expected, other] of FILTERS) {
    const level = path.split("/").at(-1) as keyof typeof DEEPEST;
    const answered = async (filters: string) =>
      read(handle, `GET ${path}?${filters}`).catch((error: unknown) => {
        throw new Error(`${path}?${filters}: ${(error as Error).message}`);
      });
    // oxlint-disable-next-line no-await-in-loop -- one search after another, so a failure names its own.
    const { rows, warnings } = await answered(fits);
    const found = uidsOf(rows, level);
    const wanted = typeof expected === "number" ? expected : expected.toSorted();
    must(
      JSON.stringify(typeof expected === "number" ? new Set(found).size : found) === JSON.stringify(wanted),
      `${path}?${fits} answered ${found.slice(0, 20).join(", ")}`,
    );
    for (const said of warnings) told.set(said, [...(told.get(said) ?? []), fits]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const nothing = await answered(other);
    must(nothing.rows.length === 0, `${path}?${other} answered ${nothing.rows.length} rows`);
  }
  for (const [said, by] of told) console.log(`#     ${by.length} x ${said} (${by.slice(0, 4).join("; ")})`);
});

await check(
  "an & in a value is refused, ? in its place finds the study, and so does a name with a - in it",
  async () => {
    const sent = log.length;
    const said = await refusal(read(handle, "/studies?StudyDescription=Head %26 neck"));
    must(said.startsWith("StudyDescription takes no &") && said.endsWith("Nothing was sent."), said);
    equal(log.length, sent);
    for (const filter of ["StudyDescription=Head ? neck", "StudyDescription=Head ?*", "PatientName=Smith-Jones*"]) {
      // oxlint-disable-next-line no-await-in-loop -- one search after another.
      const { rows } = await read(handle, `/studies?${filter}`);
      equal([filter, uidsOf(rows, "studies")], [filter, studies(8)]);
    }
  },
);

if (input.mode.startsWith("dcm4chee")) {
  await check("a patient is found by another of their numbers", async () => {
    for (const [filters, issuer] of [
      ["PatientID=MN-2", "LIBREDB"],
      ["PatientID=MN-2&IssuerOfPatientID=ELSEWHERE", "LIBREDB"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one search after another.
      const { rows } = await read(handle, `/studies?${filters}`);
      equal([filters, uidsOf(rows, "studies")], [filters, studies(8)]);
      equal([rows[0]?.PatientID, rows[0]?.IssuerOfPatientID], ["MN-1", issuer]);
      must(JSON.stringify(rows[0]?.OtherPatientIDsSequence).includes("MN-2"), "the other number is not shown");
    }
  });
}

await check("every row of a long search comes once, page by page", async () => {
  const series = `/studies/${uid(200)}/series/${uid(200, 1)}/instances`;
  for (const [statement, size, count] of [
    [series, 500, input.instances],
    ["/studies", 7, all],
    [`${series}?limit=250`, 100, 250],
  ] as const) {
    const sent = log.length;
    const started = performance.now();
    // oxlint-disable-next-line no-await-in-loop -- one result after another.
    const { found, warnings } = await paged(handle, statement, size);
    equal([found.length, new Set(found).size], [count, count]);
    const seconds = ((performance.now() - started) / 1_000).toFixed(1);
    console.log(`#     ${count} rows, ${size} to a page: ${log.length - sent} requests, ${seconds} s`);
    console.log(`#     ${JSON.stringify(warnings)}`);
  }
});

await check("a limit says that more follow, and an offset begins behind the rows before it", async () => {
  const { rows, warnings } = await read(handle, "/studies?PatientID=MR-?&limit=2");
  equal(rows.length, 2);
  equal(warnings, ["The first 2 studies, as limit says. More follow: raise it or take it out."]);
  const rest = await read(handle, "/studies?PatientID=MR-?&offset=2");
  equal([...uidsOf(rows, "studies"), ...uidsOf(rest.rows, "studies")].toSorted(), studies(1, 2, 3, 4, 5, 6));
  const behind = await read(handle, "/studies?offset=900");
  equal([behind.rows, behind.warnings], [[], ["The archive gave no studies from offset 900 on. Fewer may match."]]);
});

await check("the elements that are asked for stand in the rows, or are said to have no value there", async () => {
  const instance = `/studies/${uid(1)}/series/${uid(1, 1)}/instances?InstanceNumber=1`;
  const { rows, warnings } = await read(handle, `${instance}&includefield=ReferencedImageSequence,Rows,Columns`);
  const [row] = rows;
  equal([rows.length, row?.Rows], [1, 8]);
  const without =
    "The archive gave no value for ReferencedImageSequence. Its metadata may have one: GET /studies/<UID>/metadata.";
  const isShown = JSON.stringify(row?.ReferencedImageSequence ?? null).includes("Localizer");
  must(
    isShown !== warnings.includes(without),
    `it is ${JSON.stringify(row?.ReferencedImageSequence)}, ${warnings.join()}`,
  );
  console.log(`#     the sequence is ${isShown ? "shown" : "said to have no value"}`);
});

/* ---- metadata ---- */

await check("metadata has a row for each instance, and its values are as they were stored", async () => {
  const path = `/studies/${uid(1)}`;
  const counted = [
    [`${path}/metadata`, 6],
    [`${path}/series/${uid(1, 2)}/metadata`, 3],
    [`${path}/series/${uid(1, 1)}/instances/${uid(1, 1, 1)}/metadata`, 1],
  ] as const;
  for (const [statement, count] of counted) {
    // oxlint-disable-next-line no-await-in-loop -- one request after another.
    equal((await read(handle, statement)).rows.length, count);
  }
  const { rows, texts } = await read(handle, `GET ${counted[2][0]}`);
  const row = rows[0] as Record<string, unknown>;
  equal(
    [row.PatientName, row.PatientBirthDate, row.StudyTime, row.Modality],
    ["Testa^Anna^Maria^Dr^Jr", "19630712", "101530.250000", "CT"],
  );
  must(String(row.PixelData).startsWith("(bytes"), `the pixels are ${JSON.stringify(row.PixelData)}`);
  must(JSON.stringify(row.ReferencedImageSequence).includes("Localizer"), "the nested sequence is shown");
  must(JSON.stringify(row["00091001"]).includes("a private text"), "the private element is shown");
  console.log(`#     ${JSON.stringify([row.ImagePositionPatient, row["00189073"], row.AcquisitionDuration, texts])}`);
});

await check("names in other spellings are shown as they are", async () => {
  const { rows } = await read(handle, "/studies?PatientID=MR-?");
  const names = rows.map(({ PatientName }) => String(PatientName));
  const { rows: inLowerCase } = await read(handle, "/studies?PatientName=testa*");
  console.log(`#     testa* finds ${inLowerCase.map(({ PatientName }) => String(PatientName)).join(", ")}`);
  for (const name of ["Örnek^Ayşe", "Müller^Jörg", "Yamada^Tarou=山田^太郎=やまだ^たろう"]) {
    must(names.includes(name), `${name} is not among ${names.join(", ")}`);
  }
});

/* ---- what is not sent ---- */

await check("a text with a filter that may be passed over, or that is no read, is not sent", async () => {
  const sent = log.length;
  for (const statement of [
    "GET /studies?Manufacturer=x",
    "GET /studies?PatientNmae=Testa",
    "GET /studies?PatientName=",
    "GET /studies?PatientName=*",
    "GET /studies?StudyDate=2026",
    "GET /studies?limit=0",
    "GET /studies?includefield=NoSuchElement",
    `DELETE /studies/${uid(1)}`,
    `POST /studies/${uid(1)}/reject/113001%5EDCM`,
    "POST /studies",
    `GET /studies/${uid(1)}`,
    `GET /studies/${uid(1)}/rendered`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after another.
    const said = await refusal(read(handle, statement));
    must(said.endsWith("Nothing was sent."), `${statement}: ${said}`);
  }
  equal(log.length, sent);
});

/* ---- refusals and what ends a request ---- */

await check("what is not there is told of without its UID", async () => {
  for (const path of ["/studies/2.25.4711/metadata", "/studies/2.25.4711/series"]) {
    // oxlint-disable-next-line no-await-in-loop -- one request after another.
    const said = await read(handle, path).then(
      ({ rows, warnings }) => `${rows.length} rows, ${JSON.stringify(warnings)}`,
      ({ message }: Error) => message,
    );
    must(!said.includes("4711"), said);
    console.log(`#     ${path}: ${said}`);
  }
});

await check("a wrong sign-in fails the open", async () => {
  console.log(`#     ${await refusal(open({ password: "another-made-up-secret-0001" }))}`);
  const none = { authMethod: "none", user: "", password: "", tokenUrl: "" };
  console.log(`#     without one: ${await refusal(open(none))}`);
});

await check("a cancel and a time that runs out end a search, and close what it read from", async () => {
  heldMs = 300;
  const [sent, leftBefore] = [log.length, left];
  const run = refusal(read(handle, "/instances", undefined, "run-1"));
  // oxlint-disable-next-line no-await-in-loop -- it waits until the request is there.
  while (log.length === sent) await new Promise((resume) => setTimeout(resume, 5));
  await impl.console.cancel(handle, { runId: "run-1" }, context());
  equal(await run, "The request was cancelled.");
  const late = impl.console.execute(handle, { statement: "/instances", page: { unlimited: true } }, context(100));
  equal(await refusal(late), "The archive did not answer within 1 second.");
  await new Promise((resume) => setTimeout(resume, 100));
  equal(left - leftBefore, 2);
  heldMs = 0;
});

/* ---- over everything above ---- */

await check("every request was a read without a body, in one of nine forms", async () => {
  const within = "(?:/studies/[0-9.]+(?:/series/[0-9.]+(?:/instances/[0-9.]+)?)?)";
  const reads = [new RegExp(`^${within}?/(?:studies|series|instances)\\?`), new RegExp(`^${within}/metadata$`)];
  for (const { method, address, length } of log) {
    const path = address.replace(input.basePath, "");
    must(method === "GET" && length === undefined && reads.some((form) => form.test(path)), `${method} ${address}`);
  }
  console.log(`#     ${log.length} requests`);
});

await check("no credential is in anything it told", async () => {
  const secrets = [GATE.password, gateHeader.slice(6), input.client?.secret];
  const everything = seen.join("\n");
  for (const secret of secrets) if (secret !== undefined) must(!everything.includes(secret), "a credential was told");
});

await impl.close(handle, context());
proxy.close();
proxy.closeAllConnections();
console.log(`# ${input.mode}, ${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
