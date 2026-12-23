/**
 * Whether a connection may write, as one decision: off unless the Writes field allows it, off while anything holds the
 * connection read-only, each refusal in the sentence that names what to change; and the gate of every write command
 * through the served record, step by step, with no request sent and no transport that could send one.
 */
import { describe, expect, test } from "bun:test";
import type { OpenPolicy } from "@libredb/provider-sdk/calls";
import { buildS3ConnectionOptions } from "../../src/connection-options";
import { S3_COMMAND_TABLE } from "../../src/console/commands";
import { DatabaseConfigError, RefusedBeforeSendError } from "../../src/kinds";
import { s3ProviderImpl } from "../../src/provider";
import { isS3Write, mayWrite, refuseWrite, S3_UPLOAD, S3_WRITE_KINDS } from "../../src/write-policy";
import { s3Connection } from "../helpers/connection";
import { bucketsXml, fakeS3Transport, objectsXml, xmlAnswer } from "../helpers/fake-transport";
import {
  AGENT_METADATA,
  AGENT_STATEMENTS,
  EDITOR,
  fakeTransportSeam,
  openContext,
  READ_ONLY_CONNECTION,
  rejection,
  served,
  servedProvider,
} from "../helpers/served";

/** One accepted text per write command, each on bucket sales. */
const WRITES: Readonly<Record<string, string>> = {
  rm: "aws s3 rm s3://sales/a.csv",
  cp: "aws s3 cp s3://sales/a.csv s3://sales/b.csv",
  mb: "aws s3 mb s3://sales",
  rb: "aws s3 rb s3://sales",
  "delete-object": "aws s3api delete-object --bucket sales --key a.csv --version-id v1",
  "copy-object": "aws s3api copy-object --bucket sales --key b.csv --copy-source sales/a.csv",
  "put-object-tagging": `aws s3api put-object-tagging --bucket sales --key a.csv --tagging '{"TagSet":[]}'`,
  "abort-multipart-upload": "aws s3api abort-multipart-upload --bucket sales --key a.csv --upload-id u1",
};
const KINDS = Object.keys(WRITES);

/** What the console adds to a refused cp, which may be after a file. */
const HINT = (verb: string) =>
  verb === "cp" ? " To save an object as a file, use the object's Download in Studio." : "";
const NOT_ALLOWED = (verb: string) =>
  `${verb} writes, and this connection allows no writes: Studio writes to object storage only where Writes is Allowed on the connection. Nothing was sent.`;
const READ_ONLY = {
  connection: (verb: string) =>
    `${verb} writes, and this connection is read-only: turn off Read-only in its settings to write. Nothing was sent.`,
  seed: (verb: string) =>
    `${verb} writes, and this connection is read-only (set in the operator's seed file). Nothing was sent.`,
  "execution-profile": (verb: string) =>
    `${verb} writes, and this run opens the connection read-only (agent execution profile). Nothing was sent.`,
};

describe("the decision", () => {
  test("no connection refuses nothing: the confirmation reader reads the text alone", () => {
    expect(refuseWrite("rm", {})).toBeUndefined();
  });

  test("the field first, then the read-only mode by its source", () => {
    expect(refuseWrite("rm", { writes: true })).toBeUndefined();
    expect(refuseWrite("rm", { writes: false })).toBe(NOT_ALLOWED("rm"));
    for (const source of ["connection", "seed", "execution-profile"] as const) {
      expect(refuseWrite("rm", { writes: true, readOnly: source })).toBe(READ_ONLY[source]("rm"));
      expect(refuseWrite("rm", { writes: false, readOnly: source })).toBe(NOT_ALLOWED("rm"));
      expect(refuseWrite("rm", { readOnly: source })).toBe(READ_ONLY[source]("rm"));
    }
  });

  test("an upload is refused in the same words", () => {
    expect(refuseWrite(S3_UPLOAD, { writes: true })).toBeUndefined();
    expect(refuseWrite(S3_UPLOAD, { writes: false })).toBe(NOT_ALLOWED("An upload"));
    expect(refuseWrite(S3_UPLOAD, { writes: true, readOnly: "seed" })).toBe(READ_ONLY.seed("An upload"));
  });

  test("the write commands are the table's rows that change something, and no other", () => {
    expect([...S3_WRITE_KINDS]).toEqual(KINDS as never);
    expect(S3_COMMAND_TABLE.map(({ operation }) => operation).filter(isS3Write)).toEqual(KINDS as never);
    // Every other row lists, reads, links to or previews.
    for (const { service, operation } of S3_COMMAND_TABLE.filter((entry) => !isS3Write(entry.operation)))
      expect([operation, service === "s3api" ? /^(?:list|head|get)-/.test(operation) : true]).toEqual([
        operation,
        true,
      ]);
  });
});

describe("the connection's field", () => {
  const optionsOf = (connection: Record<string, unknown>, policy: OpenPolicy = EDITOR, seedId?: string) =>
    buildS3ConnectionOptions({
      connection: s3Connection(connection),
      ...(seedId === undefined ? {} : { seedId }),
      refuseWrites: policy.refuseWrites,
      executionReadOnly: policy.readOnly,
    });

  test("absent, empty and refuse are off; allow is on; anything else refuses the connection and quotes nothing", () => {
    for (const writes of [undefined, null, "", "refuse"]) expect(optionsOf({ writes }).writes).toBe(false);
    expect(optionsOf({ writes: "allow" }).writes).toBe(true);
    for (const writes of ["Allow", "yes", " allow"])
      expect(() => optionsOf({ writes })).toThrow(
        new DatabaseConfigError("Writes must be refuse or allow; left out, it is refuse. Nothing was sent."),
      );
    expect(() => optionsOf({ writes: true })).toThrow("The connection's writes must be a string; nothing was sent.");
  });

  test("a connection may write only where the field allows it and nothing holds it read-only", () => {
    expect(mayWrite(optionsOf({ writes: "allow" }))).toBe(true);
    expect(mayWrite(optionsOf({}))).toBe(false);
    expect(mayWrite(optionsOf({ writes: "allow" }, READ_ONLY_CONNECTION))).toBe(false);
    expect(mayWrite(optionsOf({ writes: "allow" }, READ_ONLY_CONNECTION, "seed-1"))).toBe(false);
    expect(mayWrite(optionsOf({ writes: "allow" }, AGENT_STATEMENTS))).toBe(false);
  });
});

test("a session that may not write holds no client that writes", async () => {
  const holdsWriter = async (connection: Record<string, unknown>, policy: OpenPolicy) => {
    const fake = fakeS3Transport(() => xmlAnswer(bucketsXml(["sales"])));
    const impl = s3ProviderImpl({ openTransport: fakeTransportSeam(fake.createTransport) });
    const { handle } = await impl.open(openContext({ connection, policy }));
    return handle.writer !== null;
  };
  expect(await holdsWriter({ writes: "allow" }, EDITOR)).toBe(true);
  expect(await holdsWriter({}, EDITOR)).toBe(false);
  expect(await holdsWriter({ writes: "refuse" }, EDITOR)).toBe(false);
  for (const policy of [READ_ONLY_CONNECTION, AGENT_STATEMENTS, AGENT_METADATA])
    expect(await holdsWriter({ writes: "allow" }, policy)).toBe(false);
});

describe.each(KINDS)("%s, at each step of the gate", (kind) => {
  const text = WRITES[kind] as string;

  /** A connection of `connection` under `policy`, whose server would answer anything, and what it was sent. */
  async function opened(connection: Record<string, unknown>, policy: OpenPolicy = EDITOR, seedId?: string) {
    const fake = fakeS3Transport((request) =>
      request.target.path === "/" ? xmlAnswer(bucketsXml(["sales"])) : xmlAnswer(objectsXml({ keys: [] })),
    );
    const s3 = servedProvider(
      { connection, policy, ...(seedId === undefined ? {} : { seedId }) },
      served({ openTransport: fakeTransportSeam(fake.createTransport) }),
    );
    await s3.connect();
    const before = fake.exchanges.length;
    return { s3, fake, sent: () => fake.exchanges.length - before };
  }

  test.each<[string, Record<string, unknown>, OpenPolicy, string | undefined, string]>([
    ["a connection saved before the field", {}, EDITOR, undefined, NOT_ALLOWED(kind)],
    ["a connection that does not allow it", { writes: "refuse" }, EDITOR, undefined, NOT_ALLOWED(kind)],
    ["a connection set read-only", { writes: "allow" }, READ_ONLY_CONNECTION, undefined, READ_ONLY.connection(kind)],
    ["a read-only seed", { writes: "allow" }, READ_ONLY_CONNECTION, "seed-1", READ_ONLY.seed(kind)],
  ])(
    "%s refuses it, sends nothing and has no transport that could",
    async (_, connection, policy, seedId, sentence) => {
      const { s3, fake, sent } = await opened(connection, policy, seedId);
      const error = await rejection(s3.query(text));
      expect(error).toBeInstanceOf(RefusedBeforeSendError);
      expect((error as Error).message).toBe(`${sentence}${HINT(kind)}`);
      expect(sent()).toBe(0);
      expect(fake.built.map(({ writeMethods }) => writeMethods)).toEqual([undefined]);
    },
  );

  test("a bucket outside the pin is refused, with nothing sent", async () => {
    const { s3, sent } = await opened({ writes: "allow", database: "other" });
    expect(((await rejection(s3.query(text))) as Error).message).toStartWith(
      "The command names a bucket other than this connection's other",
    );
    expect(sent()).toBe(0);
  });

  test.each([
    ["statements", AGENT_STATEMENTS, "queryReadOnly"],
    ["metadata", AGENT_METADATA, "query"],
  ] as const)(
    "an agent's %s session refuses it, whatever the field says, over a transport with no writes",
    async (_, policy, sentThrough) => {
      const { s3, fake, sent } = await opened({ writes: "allow" }, policy);
      const budget = { statementTimeoutMs: 5_000, maxResultRows: 10, maxResultBytes: 10_000 };
      // Studio's host sends a session only the execute its policy takes, so each is asked through that one.
      const run = sentThrough === "query" ? s3.query(text) : s3.queryReadOnly(text, budget);
      expect(await rejection(run)).toBeInstanceOf(RefusedBeforeSendError);
      expect(sent()).toBe(0);
      expect(fake.built.map(({ writeMethods }) => writeMethods)).toEqual([undefined]);
    },
  );
});
