/**
 * Each provider package's matching of a credential's forms held to realistic text: the package's own captured server
 * answers under its `tests/fixtures/`, read at run time. A `legacy-` file is a parity record of a legacy
 * implementation, no server's text, so it is not read. libredb-studio held this property over its own fixtures and the
 * packages' captures while they lived in its tree, and left it to this repository at the split, where each package
 * holds its own copy of the rule (`src/server-text.ts`) and its own captures. The property runs once per package, over
 * that package's module and fixtures, and a package whose module exports no `secretForms` or no `serverText` is refused
 * by name, but for the packages `FORMS_ONLY` lists.
 *
 * A text is withheld when `serverText` answers other than the text itself. A generated credential of any common shape
 * withholds none of the texts. For a word the texts themselves use, reading a text through its JSON string escapes
 * withholds nothing the text as written, or as Studio's logger writes it without the control characters it drops
 * (scripts/tests/helpers/logged-text.ts), does not already hold. The logger's text is what a log line shows, so a word
 * a dropped control character splits is withheld rightly, and a planted text holds that case whatever the corpus
 * holds. Every text the base64 offset forms withhold holds the word base64-encoded behind a prefix, its first
 * character tolerated in the top bits the prefix's characters carry, and a planted text holds that case for every
 * sampled word.
 *
 * Ported from libredb-studio's tests/unit/db/server-text-ordinary-text.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { withoutDroppedControls } from "../helpers/logged-text";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** The most words sampled from a package's corpus, spread evenly over its sorted words. */
const WORD_COUNT = 200;

/**
 * The fewest distinct texts each package's corpus holds, about nine tenths of what was measured on 2026-12-12
 * (gnmi on 2026-12-28), so an empty corpus or a broken reading fails while a pruned capture does not. A package that
 * newly holds a server-text module fails here until its floor is measured and recorded.
 */
const MIN_CORPUS_TEXTS: Readonly<Record<string, number>> = {
  // Measured on 2027-01-01.
  activemq: 490,
  // Measured on 2026-12-29: no capture, but the documented statements the package's tests read.
  athena: 1_030,
  // Measured on 2027-01-01.
  azurestorage: 275,
  bigquery: 700,
  chirpstack: 560,
  // Measured on 2026-12-29.
  chromadb: 245,
  databend: 1_750,
  // Measured on 2026-12-29: no capture, but the names of the function reference.
  databricks: 1_150,
  // Measured on 2026-12-29.
  consul: 185,
  // Measured on 2026-12-28.
  couchdb: 310,
  // Measured on 2027-01-02.
  cratedb: 970,
  // Measured on 2026-12-30.
  cubrid: 1_030,
  // Measured on 2026-12-30: no capture, but failures written after the server's and the names of the function reference.
  dremio: 395,
  // Measured on 2026-12-29.
  // Measured on 2027-01-02.
  dgraph: 200,
  // Measured on 2027-01-02.
  dicomweb: 145,
  dynamodb: 410,
  // Measured on 2026-12-30: no capture, but the names, statements and errors written by hand for the package's tests.
  exasol: 520,
  // Measured on 2027-01-02.
  fhir: 210,
  firestore: 490,
  gnmi: 330,
  // Measured on 2027-01-01.
  graylog: 380,
  // Measured on 2026-12-30.
  greptimedb: 505,
  harper: 1_660,
  // Measured on 2026-12-28.
  hive: 700,
  // Measured on 2027-01-01.
  iceberg: 1_500,
  // Measured on 2026-12-29.
  ignite: 1_130,
  influxdb: 2_700,
  // Measured on 2026-12-29.
  iotdb: 1_080,
  // Measured on 2026-12-30: no capture, but the names, statements and errors written by hand for the package's tests.
  iris: 390,
  kubernetes: 900,
  // Measured on 2027-01-01: no capture, but the names of the attributes of three servers' schemas.
  ldap: 2_360,
  // Measured on 2027-01-01.
  loki: 208,
  // Measured on 2026-12-29.
  manticore: 230,
  // Measured on 2026-12-29.
  meilisearch: 240,
  milvus: 8_400,
  // Measured on 2026-12-29.
  nats: 600,
  qdrant: 6_000,
  // Measured on 2026-12-29.
  questdb: 570,
  // Measured on 2026-12-29.
  redshift: 1_280,
  // Measured on 2026-12-29.
  rqlite: 280,
  s3: 145_000,
  // Measured on 2026-12-28.
  saphana: 440,
  // Measured on 2026-12-30: no capture, but the statements and errors written by hand for the package's tests.
  salesforce: 250,
  snowflake: 19_000,
  spark: 4_000,
  // Measured on 2026-12-28.
  solr: 220,
  // Measured on 2026-12-29.
  spanner: 1_700,
  // Measured on 2027-01-01.
  sparql: 350,
  // Measured on 2026-12-29.
  surrealdb: 1_380,
  // Measured on 2026-12-29.
  tdengine: 415,
  thethingsstack: 500,
  // Measured on 2026-12-30.
  timeplus: 480,
  // Measured on 2027-01-01.
  typesense: 208,
  // Measured on 2027-01-01.
  victorialogs: 185,
  weaviate: 2_300,
};

/**
 * The fewest texts a reading reads in each package's corpus (`readableTexts`), about nine tenths of what was measured on
 * 2026-12-12 (gnmi on 2026-12-28), so a broken filter fails rather than passing over nothing. libredb-studio's own
 * corpus held a bound of 1,000; a package's own captures hold fewer.
 */
const MIN_READABLE_TEXTS: Readonly<Record<string, number>> = {
  // Measured on 2027-01-01.
  activemq: 69,
  // Measured on 2026-12-29.
  athena: 99,
  // Measured on 2027-01-01.
  azurestorage: 36,
  chirpstack: 32,
  // Measured on 2026-12-29.
  chromadb: 75,
  // Measured on 2026-12-29.
  consul: 93,
  // Measured on 2026-12-28.
  couchdb: 115,
  // Measured on 2027-01-02.
  cratedb: 475,
  // Measured on 2026-12-30.
  cubrid: 30,
  databend: 270,
  // Measured on 2027-01-02.
  dgraph: 71,
  // Measured on 2027-01-02.
  dicomweb: 46,
  // Measured on 2027-01-02.
  fhir: 99,
  firestore: 72,
  gnmi: 34,
  // Measured on 2027-01-01.
  graylog: 70,
  // Measured on 2026-12-30.
  greptimedb: 180,
  harper: 400,
  // Measured on 2027-01-01.
  iceberg: 160,
  // Measured on 2026-12-29.
  ignite: 56,
  influxdb: 570,
  // Measured on 2026-12-29.
  iotdb: 19,
  kubernetes: 300,
  // Measured on 2027-01-01.
  loki: 54,
  // Measured on 2026-12-29.
  manticore: 108,
  // Measured on 2026-12-29.
  meilisearch: 84,
  milvus: 88,
  // Measured on 2026-12-29.
  nats: 310,
  qdrant: 650,
  // Measured on 2026-12-29.
  questdb: 160,
  // Measured on 2026-12-29.
  rqlite: 100,
  s3: 475,
  // Measured on 2026-12-30.
  salesforce: 18,
  snowflake: 300,
  // Measured on 2026-12-28.
  solr: 96,
  // Measured on 2026-12-29.
  spanner: 440,
  spark: 240,
  // Measured on 2027-01-01.
  sparql: 157,
  // Measured on 2026-12-29.
  surrealdb: 230,
  // Measured on 2026-12-30.
  timeplus: 246,
  // Measured on 2027-01-01.
  typesense: 69,
  // Measured on 2027-01-01.
  victorialogs: 60,
  weaviate: 300,
};

/** Below this many readable texts a floor would mean nothing, and a package is listed in `READABLE_TOO_FEW` instead. */
const READABLE_MEANINGFUL = 20;

/** Packages whose captures hold too few readable texts for a floor, each with its reason; a listing goes stale at 20. */
const READABLE_TOO_FEW: Readonly<Record<string, string>> = {
  bigquery: "its captures hold one text with a JSON escape or a dropped control character, measured on 2026-12-12",
  databricks: "its fixtures hold no text with a JSON escape, measured on 2026-12-29",
  dremio: "its fixtures hold 14 texts with a JSON escape, measured on 2026-12-30",
  dynamodb: "its captures hold eight texts with a JSON escape, measured on 2026-12-28",
  exasol: "its fixtures hold no text with a JSON escape, measured on 2026-12-30",
  hive: "its captures hold 12 texts with a JSON escape or a dropped control character, measured on 2026-12-28",
  iris: "its fixtures hold 9 texts with a JSON escape, measured on 2026-12-30",
  ldap: "its fixture holds no text with a JSON escape, measured on 2027-01-01",
  redshift: "its fixtures hold four texts with a JSON escape, measured on 2026-12-29",
  saphana: "its captures hold eight texts with a dropped control character or a JSON escape, measured on 2026-12-28",
  tdengine: "its captures hold two texts with a JSON escape, measured on 2026-12-29",
  thethingsstack: "its captures hold one text with a JSON escape, measured on 2026-12-28",
};

/** Packages whose server-text module states only the forms: no `serverText` reads a text there, so no property does. */
const FORMS_ONLY: Readonly<Record<string, string>> = {
  oxia: "its module exports only secretForms, which its connection options keep; it holds no reading of a server text",
  zookeeper:
    "its module exports only secretForms: the server sends no text but the answer to srvr, of which the package shows a version, a mode and a number, each matched by its own pattern",
};

interface ServerTextModule {
  readonly secretForms: (secrets: readonly string[]) => readonly string[];
  readonly serverText: (raw: string, forms: readonly string[]) => string;
}

/** Every provider package holding `src/server-text.ts`, by directory name, sorted. */
function serverTextPackages(): string[] {
  return readdirSync(join(REPOSITORY_ROOT, "providers"))
    .filter((name) => existsSync(join(REPOSITORY_ROOT, "providers", name, "src", "server-text.ts")))
    .sort();
}

/** The package's server-text module, refused by name when it lacks one of the two functions the property reads. */
async function serverTextModule(name: string): Promise<ServerTextModule> {
  const loaded = (await import(join(REPOSITORY_ROOT, "providers", name, "src", "server-text.ts"))) as Record<
    string,
    unknown
  >;
  const missing = ["secretForms", "serverText"].filter((member) => typeof loaded[member] !== "function");
  if (missing.length > 0)
    throw new Error(`providers/${name}/src/server-text.ts exports no ${missing.join(" and no ")}`);
  return loaded as unknown as ServerTextModule;
}

/** Every JSON string value and every line of a captured body under `directory`, trimmed, 8 to 65,536 characters. */
function corpus(directory: string): string[] {
  const texts = new Set<string>();
  const add = (value: string) => {
    const text = value.trim();
    if (text.length >= 8 && text.length <= 64 * 1024) texts.add(text);
  };
  const walk = (value: unknown): void => {
    if (typeof value === "string") add(value);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value !== null && typeof value === "object") for (const item of Object.values(value)) walk(item);
  };
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      const info = statSync(path);
      if (info.isDirectory()) visit(path);
      else if (info.size <= MAX_FILE_BYTES && /\.(json|txt|log|ndjson)$/.test(entry) && !entry.startsWith("legacy-")) {
        const raw = readFileSync(path, "utf8");
        if (entry.endsWith(".json")) {
          try {
            walk(JSON.parse(raw));
          } catch {
            // A file named .json that holds no single JSON value is read by its lines only, as every other body is.
          }
        }
        for (const line of raw.split("\n")) add(line);
      }
    }
  };
  visit(directory);
  return [...texts];
}

/** The texts a reading can change: each holding a JSON string escape or a control character the logger drops. */
function readableTexts(texts: readonly string[]): string[] {
  return texts.filter((text) => /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])|[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text));
}

const pick = (alphabet: string, length: number) =>
  Array.from(crypto.getRandomValues(new Uint32Array(length)), (value) => alphabet[value % alphabet.length]).join("");
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const ALNUM = `${LOWER}${LOWER.toUpperCase()}0123456789`;

/** Words of 6 to 12 lowercase letters the texts use, at most `WORD_COUNT`, spread evenly over their sorted list. */
function corpusWords(texts: readonly string[]): string[] {
  const words = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(/\b[a-z]{6,12}\b/g)) words.add(match[0]);
  const sorted = [...words].sort();
  const count = Math.min(WORD_COUNT, sorted.length);
  const step = sorted.length / count;
  return Array.from({ length: count }, (_, index) => sorted[Math.floor(index * step)] as string);
}

const unpadded = (value: string) => Buffer.from(value, "utf8").toString("base64").replace(/=+$/, "");

/**
 * Whether a run of the base64 alphabet decodes, at some alignment, to the word's bytes after its first, preceded by a
 * byte that agrees with its first byte in the low 4 bits. The run is decoded to its end.
 */
function holdsWordAtOffset(run: string, word: string): boolean {
  const bytes = Buffer.from(word, "utf8");
  const tail = bytes.subarray(1);
  for (let align = 0; align < 4; align++) {
    const decoded = Buffer.from(run.slice(align), "base64");
    for (let at = decoded.indexOf(tail, 1); at !== -1; at = decoded.indexOf(tail, at + 1)) {
      if (((decoded[at - 1] as number) & 0x0f) === ((bytes[0] as number) & 0x0f)) return true;
    }
  }
  return false;
}

/**
 * Texts holding `word` base64-encoded behind a one-byte and behind a two-byte prefix, as a binary payload's does. The
 * label holds no lowercase word, so a sampled word is never in it as written (Studio's label, `payload`, is one).
 */
function plantedOffsetTexts(word: string): string[] {
  return ([1, 2] as const).map(
    (offset) => `B64: ${Buffer.concat([Buffer.alloc(offset, 0xa5), Buffer.from(word, "utf8")]).toString("base64")}`,
  );
}

/**
 * Each pair of a word and a text the module withholds through a reading while neither the text as written nor the
 * text as the logger writes it holds one of the word's forms, the text printed as a JSON string.
 */
function addedByReadings(module: ServerTextModule, words: readonly string[], candidates: readonly string[]) {
  const added: [string, string][] = [];
  for (const word of words) {
    const forms = module.secretForms([word]);
    for (const text of candidates) {
      const logged = withoutDroppedControls(text);
      if (
        module.serverText(text, forms) !== text &&
        !forms.some((form) => text.includes(form) || logged.includes(form))
      ) {
        added.push([word, JSON.stringify(text)]);
      }
    }
  }
  return added;
}

describe("the texts a reading reads", () => {
  test("a text with a JSON string escape or a control character the logger drops is readable, and a plain one is not", () => {
    expect(
      readableTexts([
        'name "a\\u0041b"',
        'path "a\\/b"',
        'quote \\" here',
        "bell \u0007 here",
        "plain text with no escape",
        "a line\nbreak",
      ]),
    ).toEqual(['name "a\\u0041b"', 'path "a\\/b"', 'quote \\" here', "bell \u0007 here"]);
  });

  test("every package has a readable floor or is listed as reading too few, and a listed package still reads too few", () => {
    for (const name of Object.keys(MIN_CORPUS_TEXTS)) {
      expect({
        name,
        placed: (MIN_READABLE_TEXTS[name] === undefined) !== (READABLE_TOO_FEW[name] === undefined),
      }).toEqual({ name, placed: true });
    }
    for (const name of Object.keys(READABLE_TOO_FEW)) {
      const readable = readableTexts(corpus(join(REPOSITORY_ROOT, "providers", name, "tests", "fixtures")));
      expect({ name, tooFew: readable.length < READABLE_MEANINGFUL }).toEqual({ name, tooFew: true });
    }
  });
});

describe("the packages holding a server-text module", () => {
  test("each has a measured corpus floor or is listed as stating only the forms, and every entry names one", () => {
    const packages = serverTextPackages();
    expect(packages.length).toBeGreaterThan(10);
    expect(packages.filter((name) => MIN_CORPUS_TEXTS[name] === undefined && FORMS_ONLY[name] === undefined)).toEqual(
      [],
    );
    expect(
      [...Object.keys(MIN_CORPUS_TEXTS), ...Object.keys(FORMS_ONLY)].filter((name) => !packages.includes(name)),
    ).toEqual([]);
  });

  test("a listed forms-only module still exports no serverText, so the listing is not stale", async () => {
    await Promise.all(
      Object.keys(FORMS_ONLY).map((name) =>
        expect(serverTextModule(name)).rejects.toThrow(`providers/${name}/src/server-text.ts exports no serverText`),
      ),
    );
  });
});

describe.each(Object.keys(MIN_CORPUS_TEXTS))("providers/%s: its matching on its own server text", (name) => {
  const texts = corpus(join(REPOSITORY_ROOT, "providers", name, "tests", "fixtures"));
  const words = corpusWords(texts);

  test("the corpus is the captured server text it is meant to be", () => {
    expect(texts.length).toBeGreaterThanOrEqual(MIN_CORPUS_TEXTS[name] as number);
    expect(words.length).toBeGreaterThan(50);
  });

  test("withholds no text for a generated credential of any common shape", async () => {
    const module = await serverTextModule(name);
    const credentials = Array.from({ length: 20 }, () => [
      crypto.randomUUID(),
      pick(ALNUM, 12),
      `${pick(ALNUM, 5)}"\\<>&/${pick(ALNUM, 5)}`,
      pick(`${ALNUM}-_`, 24),
      pick(LOWER, 8),
    ]).flat();
    const forms = module.secretForms(credentials);
    expect(texts.filter((text) => module.serverText(text, forms) !== text).slice(0, 5)).toEqual([]);
  }, 120_000);

  test("the readings withhold no text for a word the texts use unless the text as written, or as the logger writes it, already holds one of its forms", async () => {
    const module = await serverTextModule(name);
    const readable = readableTexts(texts);
    expect(readable.length).toBeGreaterThanOrEqual(MIN_READABLE_TEXTS[name] ?? 0);
    expect(addedByReadings(module, words, readable).slice(0, 5)).toEqual([]);
  }, 120_000);

  test("a word split by a control character the logger drops is withheld, and the property reads it as the logger writes it", async () => {
    const module = await serverTextModule(name);
    const failures: [string, string, string][] = [];
    for (const word of words) {
      const text = `name "${word.slice(0, 3)}\u0007${word.slice(3)}"`;
      const forms = module.secretForms([word]);
      const shown = JSON.stringify(text);
      if (forms.some((form) => text.includes(form))) failures.push([word, shown, "holds a form as written"]);
      if (module.serverText(text, forms) === text) failures.push([word, shown, "not withheld"]);
      for (const [, added] of addedByReadings(module, [word], [text])) failures.push([word, added, "reported"]);
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  test("the property still reports a JSON escape reading that adds a form the text as written and the logger's text lack", async () => {
    const module = await serverTextModule(name);
    const missed: [string, string[]][] = [];
    for (const word of words) {
      const hex = word.charCodeAt(3).toString(16).padStart(4, "0");
      const planted = [
        `name "${word.slice(0, 3)}\\u${hex}${word.slice(4)}"`,
        `name "${word.slice(0, 3)}\\u00\u0007${hex.slice(2)}${word.slice(4)}"`,
      ];
      const reported = addedByReadings(module, [word], planted).map(([, text]) => text);
      if (reported.length !== planted.length) missed.push([word, reported]);
    }
    expect(missed.slice(0, 5)).toEqual([]);
  });

  test("a text the offset forms add holds the word base64-encoded behind a prefix", async () => {
    const module = await serverTextModule(name);
    const unexplained: [string, string][] = [];
    const plantedMissed: [string, string][] = [];
    for (const word of words) {
      const before = [word, unpadded(word), encodeURIComponent(word)];
      const forms = module.secretForms([word]);
      const offsetForms = forms.filter((form) => !before.includes(form));
      for (const text of plantedOffsetTexts(word)) {
        const runs = text.match(/[A-Za-z0-9+/]+/g) ?? [];
        const explained = offsetForms.some((form) =>
          runs.some((run) => run.includes(form) && holdsWordAtOffset(run, word)),
        );
        const withheld = module.serverText(text, forms) !== text;
        if (before.some((value) => text.includes(value)) || !explained || !withheld) plantedMissed.push([word, text]);
      }
      for (const text of texts) {
        if (!offsetForms.some((form) => text.includes(form))) continue;
        if (before.some((value) => text.includes(value))) continue;
        if (module.serverText(text, forms) === text) unexplained.push([word, `${text} is not withheld`]);
        const runs = text.match(/[A-Za-z0-9+/]+/g) ?? [];
        if (!offsetForms.some((form) => runs.some((run) => run.includes(form) && holdsWordAtOffset(run, word)))) {
          unexplained.push([word, text]);
        }
      }
    }
    expect(unexplained.slice(0, 5)).toEqual([]);
    expect(plantedMissed.slice(0, 5)).toEqual([]);
  }, 120_000);
});
