/**
 * The s3api language's confirmation reader, the package's own (`reader: "package-function"`): Studio calls it on its
 * server with the statement and, where it tells it, the connection, for a text within the language's `maxTextBytes`,
 * and its answer is the gate's whole answer (`decidesAlone`).
 *
 * It is the legacy gate's reading, S3's row of Studio's confirmation vocabulary (`read` and `refuse` over the console
 * parser the record runs, with the browser's empty context): an accepted read names no operation and nothing asks, and a
 * refused command is refused before anything is sent with the parser's sentence. The browser knows no
 * connection, so an --endpoint-url, a --region or a bucket that names another connection's is accepted here and refused
 * by the record, which parses with the connection's own context. tests/fixtures/legacy-confirmation.json holds the
 * legacy row's reading of every text of the confirmation corpus the SDK's generator builds from
 * tests/helpers/reader-corpus.ts under the row's byte bound, then of the request corpus: 1 where `read` named the
 * command's kind and `refuse` nothing, else the first 16 hex characters of the SHA-256 of the sentence `refuse`
 * answered.
 *
 * A1, a stage 3 parity row: the browser asked the legacy row and refused locally; Studio now asks this reader on its
 * server, and a refusal is answered by the server's run gate with the same sentence. A1b: where the parser's sentence
 * echoes a word holding a control, format or separator character, which Studio refuses in a sentence it shows as one
 * line, the reader writes each such character as its \u escape; the legacy row showed it as typed. A1d: head-object,
 * get-object-tagging and preview take `--version-id`, which they gained since, so a command that holds it is read
 * further than the legacy row read it, and the sentence that lists such a command's options names it. A1e: presign,
 * which the legacy row refused by name, is a command, and whether a connection makes a link is the record's to say.
 * A1f: the eight writes the console gained, which the legacy row refused by name, are commands that ask, and the
 * refusal of every other write names them; whether a connection may write is the record's to say. A1g: the refusal of
 * get-object names the object's Download in Studio, which the legacy row had not.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  checkFunctionAnswer,
  type ConfirmationConnection,
  type ConfirmationReading,
  readFunctionSlots,
} from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import {
  composeStatementLanguageData,
  type EngineGrant,
  type ProviderManifest,
  type StatementLanguageData,
} from "@libredb/provider-sdk/manifest";
import { confirmationReaderCorpus, requestReaderCorpus } from "@libredb/provider-sdk/testing";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { s3Confirmation } from "../../src/confirmation";
import {
  parseS3Command,
  S3_BUCKET_SETTING_OPERATIONS,
  S3_COMMAND_TABLE,
  type S3OperationKind,
} from "../../src/console/commands";
import { S3_MAX_TEXT_BYTES } from "../../src/console/constants";
import { S3_STATEMENT_EXAMPLES } from "../../src/console/statement-language";
import record from "../../src/index";
import { isS3Write, S3_WRITE_KINDS, type S3WriteStance } from "../../src/write-policy";
import gate from "../fixtures/legacy-confirmation.json" with { type: "json" };
import legacy from "../fixtures/legacy-language.json" with { type: "json" };
import { CONFIRMATION_CORPUS, READER_CORPUS } from "../helpers/reader-corpus";

const manifest = manifestJson as unknown as ProviderManifest;
const [engine] = manifest.engines;
if (engine === undefined) throw new Error("The manifest declares no engine.");
const data = engine.statementLanguageData as NonNullable<StatementLanguageData>;
const SLOT = "/statementLanguageData/confirmation/function";

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The corpus the fixture was written over, in its order. */
const corpus = [...confirmationReaderCorpus(CONFIRMATION_CORPUS), ...requestReaderCorpus(READER_CORPUS)];

/** A corpus title reads over 15,000 texts, some of 64 KiB: its own bound, past bun's default. */
const CORPUS_MS = 60_000;

/** A character Studio refuses in a sentence it shows as one line: a control, a format or a separator character. */
const UNSHOWN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** `sentence` with each character `UNSHOWN` matches written as the \u escape of each of its UTF-16 code units. */
const escaped = (sentence: string): string =>
  sentence.replace(new RegExp(UNSHOWN.source, "gu"), (character) =>
    [...character]
      .flatMap((point) => Array.from({ length: point.length }, (_, at) => point.charCodeAt(at)))
      .map((unit) => `\\u${unit.toString(16).padStart(4, "0")}`)
      .join(""),
  );

/** The parser's sentence for `text` with the browser's empty context, or undefined where it accepts the text. */
function parserRefusal(text: string): string | undefined {
  const parsed = parseS3Command(text, {});
  return parsed.ok ? undefined : parsed.refusal.message;
}

const BUCKET_SETTINGS = Object.keys(S3_BUCKET_SETTING_OPERATIONS);
/** The legacy sentence of an operation the console did not run, with the reads it listed. */
const NOT_RUN = (operation: string): string =>
  `${operation} is not a read Studio runs on S3 in this version: it runs list-buckets, list-objects-v2, list-object-versions, head-bucket, head-object, get-object-tagging, get-bucket-location and get-bucket-versioning.`;
/** The legacy sentence of presign, whatever followed it. */
const PRESIGN_REFUSED =
  "presign is refused: it signs a URL with this connection's secret key, and anyone who holds the URL can read the object without credentials until it expires.";
/** The legacy sentence of a write verb or operation, which named an object's preview for a verb that copies. */
const WRITE_REFUSED = (verb: string): string =>
  `${verb} writes, and Studio's S3 support reads only in this version: run it with the AWS CLI or your server's own tools.${["cp", "mv", "sync"].includes(verb) ? " To read an object here, run preview s3://bucket/key." : ""}`;
/** The writes that no longer meet that sentence: the ones the console runs, and the ones it names another way to. */
const WRITES_READ_ON = [...S3_WRITE_KINDS, "mv", "create-bucket", "delete-bucket", "delete-object-tagging"];
/**
 * The parser's sentence in the legacy words: the reads, commands and options gained since are not in its lists, and no
 * sentence names the object's Download.
 */
function legacyWording(sentence: string): string {
  const [, unknown] = /^([^]+) is not an aws s3api command Studio runs in this version:/u.exec(sentence) ?? [];
  if (unknown !== undefined) return NOT_RUN(unknown);
  const [, write] = /^([^]+) writes, and is not one of the writes Studio runs/u.exec(sentence) ?? [];
  if (write !== undefined) return WRITE_REFUSED(write);
  return sentence
    .replace("aws s3 ls, presign, rm, cp, mb and rb, the aws s3api commands", "aws s3 ls, the aws s3api reads")
    .replace("provider doc, preview and find.", "provider doc, and preview.")
    .replace("no command: write one, such as", "no command: write one S3 read, such as")
    .replace("Studio runs one S3 command per run,", "Studio runs one S3 read per command,")
    .replace("no command Studio runs takes a blob value", "no read Studio runs takes a blob value")
    .replace(
      "which the console never does: use the object's Download in Studio, or run preview",
      "which Studio never does: run preview",
    )
    .replace("it takes --bucket, --key and --version-id.", "it takes --bucket and --key.")
    .replace(
      "it takes --format, --columns, --max-rows, --schema and --version-id.",
      "it takes --format, --columns, --max-rows and --schema.",
    );
}

describe("the confirmation reader", () => {
  test("is the package's own function at the confirmation slot, deciding alone, and every write asks", () => {
    expect(composeStatementLanguageData(data).confirmation).toEqual({
      operations: [...S3_WRITE_KINDS],
      reader: "package-function",
      function: "s3Confirmation",
      decidesAlone: true,
      safetyAnalysis: false,
      maxTextBytes: S3_MAX_TEXT_BYTES,
    });
    // Each member but the operations is the legacy row's: deciding alone, no command posted for the AI analysis, since a
    // command names buckets and keys, and the console's byte bound.
    expect(legacy.confirmation).toEqual({
      operations: [],
      decidesAlone: true,
      safetyAnalysis: false,
      maxTextBytes: 65_536,
    });
    expect(readFunctionSlots(engine).names).toContainEqual({ slot: SLOT, name: "s3Confirmation" });
    expect(record.functions?.s3?.s3Confirmation).toBe(s3Confirmation);
    expect(composeEngineGrant(engine.grants as EngineGrant).grants.decidesAlone).toBe(
      composeStatementLanguageData(data).confirmation.decidesAlone,
    );
  });

  test(
    "answers the legacy row's reading over the corpus: an accepted command names no operation, a refused one gets its sentence",
    () => {
      expect(createHash("sha256").update(JSON.stringify(corpus)).digest("hex")).toBe(gate.corpusSha256);
      expect(gate.gate).toHaveLength(corpus.length);
      let echoes = 0;
      let settings = 0;
      let listed = 0;
      let versions = 0;
      let links = 0;
      let writes = 0;
      const differing = corpus.flatMap((text, index): { text: string; legacyReading: unknown; reading: unknown }[] => {
        const legacyReading = gate.gate[index];
        const reading = s3Confirmation(text);
        // A1c: a command that names a read the console gained since met the sentence for an operation it does not run.
        const setting = BUCKET_SETTINGS.find((name) => text.includes(name));
        if (setting !== undefined && legacyReading === digest(NOT_RUN(setting))) {
          settings += 1;
          return [];
        }
        // A1e: a command that names presign, read on past it.
        if (text.includes("presign") && legacyReading === digest(PRESIGN_REFUSED)) {
          links += 1;
          return [];
        }
        // A1f: a command that names a write, read on past it.
        if (WRITES_READ_ON.some((verb) => text.includes(verb) && legacyReading === digest(WRITE_REFUSED(verb)))) {
          writes += 1;
          return [];
        }
        if (reading.kind === "operations") {
          if (reading.operations.length > 0) return [{ text, legacyReading, reading }];
          // A1d: an accepted command that names a version.
          if (legacyReading !== 1 && text.includes("--version-id")) versions += 1;
          else if (legacyReading !== 1) return [{ text, legacyReading, reading }];
          return [];
        }
        if (reading.kind === "refusal" && legacyReading === digest(reading.sentence)) return [];
        // A1c: a sentence that lists what the console runs lists what it gained since too. A1b: the legacy sentence
        // echoed an unshown character, which the reader writes as its escape.
        const said = parserRefusal(text);
        const legacySentence = said === undefined ? undefined : legacyWording(said);
        if (
          reading.kind === "refusal" &&
          said !== undefined &&
          legacySentence !== undefined &&
          legacyReading === digest(legacySentence) &&
          reading.sentence === escaped(said)
        ) {
          if (said !== legacySentence) listed += 1;
          if (UNSHOWN.test(said)) echoes += 1;
          return [];
        }
        // A1d: refused by the legacy row as an unknown option, and now read on past it.
        if (text.includes("--version-id") && legacyReading !== 1) {
          versions += 1;
          return [];
        }
        return [{ text: text.slice(0, 200), legacyReading, reading }];
      });
      expect(differing).toEqual([]);
      expect(echoes).toBeGreaterThan(0);
      expect(settings).toBeGreaterThan(0);
      expect(listed).toBeGreaterThan(0);
      expect(versions).toBeGreaterThan(0);
      expect(links).toBeGreaterThan(0);
      expect(writes).toBeGreaterThan(0);
      // Non-vacuous: the corpus holds accepted and refused commands, and commands past the request form's bound.
      expect(gate.gate.filter((row) => row === 1).length).toBeGreaterThan(500);
      expect(gate.gate.filter((row) => row !== 1).length).toBeGreaterThan(10_000);
      expect(corpus.some((text) => text.length > 4096)).toBe(true);
      expect(data.confirmation.maxTextBytes).toBe(CONFIRMATION_CORPUS.maxTextBytes);
    },
    CORPUS_MS,
  );

  test(
    "over the corpus, only a write asks, and by an operation the language data declares",
    () => {
      const named = corpus.flatMap((text) => {
        const reading = s3Confirmation(text);
        return reading.kind === "operations" ? reading.operations.map((operation) => ({ text, operation })) : [];
      });
      expect(named.filter(({ operation }) => !data.confirmation.operations.includes(operation))).toEqual([]);
      expect(named.filter(({ text, operation }) => !text.includes(operation))).toEqual([]);
      expect(named.length).toBeGreaterThan(0);
    },
    CORPUS_MS,
  );

  test("the reader answers the parser's sentence for a refused text and no operation for an accepted read", () => {
    for (const text of ["aws s3 rm s3://b/", "aws s3api get-object-attributes --bucket b --key k", "aws ec2 x", ""]) {
      const refusal = parserRefusal(text);
      expect(refusal).toBeString();
      expect(s3Confirmation(text)).toEqual({ kind: "refusal", sentence: refusal as string });
    }
    expect(s3Confirmation("aws s3 ls s3://sales/2026/")).toEqual({ kind: "operations", operations: [] });
  });

  /** One text per write the console runs, and the lines the dialog lists for it: none where one click confirms it. */
  const WRITES: readonly (readonly [operation: S3OperationKind, text: string, target: string | null])[] = [
    [
      "rm",
      "aws s3 rm s3://sales/2026/a.csv",
      'object "2026/a.csv" in bucket "sales": deleted for good unless the bucket keeps versions',
    ],
    [
      "delete-object",
      "aws s3api delete-object --bucket sales --key a.csv",
      'object "a.csv" in bucket "sales": deleted for good unless the bucket keeps versions',
    ],
    [
      "delete-object",
      "aws s3api delete-object --bucket sales --key a.csv --version-id v1",
      'version "v1" of object "a.csv" in bucket "sales": deleted for good',
    ],
    [
      "cp",
      "aws s3 cp s3://sales/a.csv s3://archive/2026/",
      'object "2026/a.csv" in bucket "archive": replaced if it is there, for good unless the bucket keeps versions',
    ],
    [
      "copy-object",
      "aws s3api copy-object --bucket archive --key b.csv --copy-source sales/a.csv",
      'object "b.csv" in bucket "archive": replaced if it is there, for good unless the bucket keeps versions',
    ],
    [
      "abort-multipart-upload",
      "aws s3api abort-multipart-upload --bucket sales --key big.bin --upload-id u1",
      'unfinished upload "u1" of object "big.bin" in bucket "sales": its parts are deleted for good',
    ],
    ["rb", "aws s3 rb s3://sales", 'bucket "sales": deleted if it is empty, with any unfinished upload in it'],
    ["mb", "aws s3 mb s3://sales", null],
    [
      "put-object-tagging",
      `aws s3api put-object-tagging --bucket sales --key a.csv --tagging '{"TagSet":[{"Key":"team","Value":"data"}]}'`,
      null,
    ],
  ];

  test.each(WRITES)(
    "a write names its operation, and what it destroys by a typed name: %s",
    (operation, text, target) => {
      const reading = s3Confirmation(text);
      expect(reading).toEqual({
        kind: "operations",
        operations: [operation],
        ...(target === null ? {} : { typed: { type: "connection-name", targets: [target] } }),
      });
      expect(checkFunctionAnswer(SLOT, reading, [text]).kind).toBe("read");
    },
  );

  /** The connection as Studio tells the reader: its read-only mode off, and the fields the package declares. */
  const told = (
    fields: ConfirmationConnection["fields"],
    held: Partial<ConfirmationConnection> = {},
  ): ConfirmationConnection => ({ readOnly: false, withheld: [], ...held, fields });

  test.each(WRITES)("a connection that allows no writes refuses one in place of asking: %s", (operation, text) => {
    const refusals: readonly (readonly [ConfirmationConnection, S3WriteStance])[] = [
      [told({ region: "us-east-1", sharingLinks: "refuse", writes: "refuse" }), { writes: false }],
      // Saved before the Sharing links and Writes fields existed.
      [told({}), { writes: false }],
      [told({ writes: "" }), { writes: false }],
      // The open refuses a value that is neither, so no such connection writes.
      [told({ writes: "ALLOW" }), { writes: false }],
      [told({ writes: "allow" }, { readOnly: true }), { writes: true, readOnly: "connection" }],
      [told({ writes: "allow" }, { readOnly: true, seedId: "s1" }), { writes: true, readOnly: "seed" }],
      [told({}, { readOnly: true }), { writes: false, readOnly: "connection" }],
    ];
    for (const [connection, stance] of refusals) {
      const reading = s3Confirmation(text, connection);
      // The sentence is the one the record's run refuses the command with on that connection.
      const run = parseS3Command(text, stance);
      if (run.ok) throw new Error("the run accepts the write");
      expect(reading).toEqual({ kind: "refusal", sentence: run.refusal.message });
      expect(run.refusal.message).toStartWith(`${operation} writes, and `);
      expect(checkFunctionAnswer(SLOT, reading, [text, connection]).kind).toBe("read");
    }
  });

  test.each(WRITES)(
    "a connection that allows writes is asked as one Studio tells nothing of: %s",
    (operation, text) => {
      const reading = s3Confirmation(text, told({ writes: "allow" }));
      expect(reading).toEqual(s3Confirmation(text));
      expect(reading).toMatchObject({ kind: "operations", operations: [operation] });
    },
  );

  test.each(WRITES)("a Writes field Studio withholds is not read as one that allows none: %s", (_operation, text) => {
    expect(s3Confirmation(text, told({}, { withheld: ["writes"] }))).toEqual(s3Confirmation(text));
    // The read-only mode is told whatever is withheld.
    expect(s3Confirmation(text, told({}, { withheld: ["writes"], readOnly: true })).kind).toBe("refusal");
  });

  test("a read, and a command refused for another reason, are answered alike whatever the connection allows", () => {
    for (const text of ["aws s3 ls s3://sales/", "preview s3://b/k", "aws s3 presign s3://b/k", "aws s3 mv a b", "x"]) {
      for (const connection of [told({}), told({ writes: "allow" }), told({}, { readOnly: true })]) {
        expect([text, s3Confirmation(text, connection)]).toEqual([text, s3Confirmation(text)]);
      }
    }
  });

  test("every write of the command table has a case above, and every other command names no operation", () => {
    expect([...new Set(WRITES.map(([operation]) => operation))].sort()).toEqual([...S3_WRITE_KINDS].sort());
    expect(S3_COMMAND_TABLE.map(({ operation }) => operation).filter(isS3Write)).toEqual([...S3_WRITE_KINDS]);
  });

  test("a name that would reorder or hide in the line is shown by its escapes, and one too long by its length", () => {
    const targetOf = (key: string, bucket = "b"): string => {
      const text = `aws s3api delete-object --bucket ${bucket} --key '${key}' --version-id ${"v".repeat(1024)}`;
      const reading = s3Confirmation(text);
      expect(checkFunctionAnswer(SLOT, reading, [text]).kind).toBe("read");
      if (reading.kind !== "operations" || reading.typed?.type !== "connection-name")
        throw new Error("nothing is asked");
      return reading.typed.targets.join("\n");
    };
    const version = "a name of 1,024 characters, too long to show";
    expect(targetOf('a\u202egnp.exe "x"')).toBe(
      `version ${version} of object "a\\u202egnp.exe \\"x\\"" in bucket "b": deleted for good`,
    );
    expect(targetOf("a\nb\u200b")).toBe(`version ${version} of object "a\\nb\\u200b" in bucket "b": deleted for good`);
    // Neither a control nor a format character, and each is drawn as nothing.
    expect(targetOf("a\ufe0f\u3164\u115f\u034f\u{e0100}\u2800")).toBe(
      `version ${version} of object "a\\ufe0f\\u3164\\u115f\\u034f\\udb40\\udd00\\u2800" in bucket "b": deleted for good`,
    );
    // The longest line the console admits: each control character of a key takes six characters.
    expect(targetOf("\u0001".repeat(1024), "b".repeat(255))).toBe(
      `version ${version} of object a name of 1,024 characters, too long to show in bucket "${"b".repeat(255)}": deleted for good`,
    );
  });

  test("a name is shown in full up to 896 characters with its quotes, so four of them and their words fit one target", () => {
    const targetOf = (version: string) => {
      const reading = s3Confirmation(`aws s3api delete-object --bucket b --key k --version-id ${version}`);
      return reading.kind === "operations" && reading.typed?.type === "connection-name" ? reading.typed.targets[0] : "";
    };
    expect(targetOf("v".repeat(894))).toBe(
      `version "${"v".repeat(894)}" of object "k" in bucket "b": deleted for good`,
    );
    expect(targetOf("v".repeat(895))).toBe(
      'version a name of 895 characters, too long to show of object "k" in bucket "b": deleted for good',
    );
  });

  test("a refusal that echoes a control, format or separator character writes it as its escape, so Studio shows the sentence", () => {
    for (const [text, character] of [
      ["aws s\u202e3 ls", "\u202e"],
      ["aws s3 l\u0007s", "\u0007"],
      ["aws s3api head-bucket --bucket b --x\u2028y", "\u2028"],
      ["aws s3 \u200bls", "\u200b"],
    ] as const) {
      const legacySentence = parserRefusal(text);
      expect([text, legacySentence?.includes(character)]).toEqual([text, true]);
      const reading = s3Confirmation(text);
      expect(reading).toEqual({ kind: "refusal", sentence: escaped(legacySentence as string) });
      if (reading.kind !== "refusal") throw new Error("not a refusal");
      expect(reading.sentence).not.toMatch(UNSHOWN);
      expect(reading.sentence).toContain(`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
      expect(checkFunctionAnswer(SLOT, reading, [text]).kind).toBe("read");
    }
  });

  test.each([
    "aws s3 ls",
    "aws s3 ls s3://sales/",
    "aws s3api list-buckets",
    "aws s3api list-objects-v2 --bucket b",
    "aws s3api list-object-versions --bucket b",
    "aws s3api head-bucket --bucket b",
    "aws s3api head-object --bucket b --key k",
    "aws s3api get-object-tagging --bucket b --key k",
    "aws s3api get-bucket-location --bucket b",
    "aws s3api get-bucket-versioning --bucket b",
    "preview s3://b/k",
    "aws s3 presign s3://b/k",
  ])("every read the console runs names no operation: %j", (text) => {
    expect(s3Confirmation(text)).toEqual({ kind: "operations", operations: [] });
  });

  test("the statement language's two examples are reads the gate never asks about", () => {
    for (const example of S3_STATEMENT_EXAMPLES) {
      expect([example, s3Confirmation(example)]).toEqual([example, { kind: "operations", operations: [] }]);
    }
  });

  test("a --region, an endpoint or a bucket only the server can check is accepted, and the record's parse refuses it", () => {
    expect(s3Confirmation("aws s3 ls --region eu-west-1")).toEqual({ kind: "operations", operations: [] });
    expect(parseS3Command("aws s3 ls --region eu-west-1", { region: "us-east-1" }).ok).toBe(false);
    expect(s3Confirmation("aws s3 ls --endpoint-url http://127.0.0.1:9001")).toEqual({
      kind: "operations",
      operations: [],
    });
    expect(s3Confirmation("aws s3 ls s3://other/")).toEqual({ kind: "operations", operations: [] });
    expect(parseS3Command("aws s3 ls s3://other/", { pinnedBucket: "sales" }).ok).toBe(false);
  });

  test("a text past 65,536 bytes never reaches the reader: the declared bound is the legacy row's, so Studio's size sentence answers it", () => {
    // Studio hands the reader a text only within the declared maxTextBytes and answers a longer one with its own
    // sentence, as it did for the legacy row's bound; the reader, handed one anyway, refuses it with the parser's.
    expect(data.confirmation.maxTextBytes).toBe(legacy.confirmation.maxTextBytes);
    const atBound = `aws s3 ls s3://sales/${"k".repeat(S3_MAX_TEXT_BYTES - "aws s3 ls s3://sales/".length)}`;
    expect(new TextEncoder().encode(atBound).length).toBe(S3_MAX_TEXT_BYTES);
    expect(s3Confirmation(atBound).kind).not.toBe("unreadable");
    const past = `${atBound}k`;
    expect(s3Confirmation(past)).toEqual({ kind: "refusal", sentence: parserRefusal(past) as string });
    expect(parserRefusal(past)).toContain("65,536 bytes");
  });

  test(
    "every answer passes the SDK's check at the confirmation slot",
    () => {
      const refused = corpus.flatMap((text) => {
        const reading: ConfirmationReading = s3Confirmation(text);
        const held = checkFunctionAnswer(SLOT, reading, [text]);
        return held.kind === "read" ? [] : [{ text: text.slice(0, 200), refusal: held.refusal }];
      });
      expect(refused).toEqual([]);
    },
    CORPUS_MS,
  );
});
