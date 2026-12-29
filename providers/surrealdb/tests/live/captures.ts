/**
 * The fixtures the tests replay: what a real server answers to each text the package sends over the seed, by each kind
 * of user, and to one text for each value, each shape of an answer and each way to fail. A gRPC server of this process
 * stands between the two and notes the frames. No answer holds a password, a hash or a key.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Client,
  credentials,
  makeClientConstructor,
  Metadata,
  Server as GrpcServer,
  ServerCredentials,
} from "@grpc/grpc-js";
import type { ServerUnaryCall, ServerWritableStream, sendUnaryData, ServiceError } from "@grpc/grpc-js";
import type { WireResponse } from "../../src/frames";
import { allowlistedServices } from "../../src/grpc-client";
import type { Captured } from "../helpers/captures";
import { callContext, connectionTo, impl, openOn, type Session } from "../helpers/served";
import { NAMES } from "./seed";
import type { Server } from "./stack";

/** Values as a text writes them; the second list needs 4.0. */
const VALUES = [
  "9007199254740993",
  "-9223372036854775808",
  "9223372036854775807",
  "1.0f",
  "0.1",
  "1e400",
  "-0.0",
  "NaN",
  "Infinity",
  "-Infinity",
  "1.10dec",
  "12345678901234567890.1234567890dec",
  "NONE",
  "NULL",
  "''",
  "true",
  "false",
  "{ a: NONE, b: NULL, c: '' }",
  "{  }",
  "[]",
  "d'2024-01-01T00:00:00.123456789Z'",
  "d'1969-12-31T23:59:59.5Z'",
  "d'-0001-01-01T00:00:00Z'",
  "d'+20000-01-01T00:00:00Z'",
  "1w2d3h4m5s6ms7us8ns",
  "0ns",
  "u'0195c1a0-0000-7000-8000-000000000001'",
  "b'00ff10'",
  "person:1",
  "person:abc",
  "person:⟨a b⟩",
  "person:u'0195c1a0-0000-7000-8000-000000000001'",
  "person:['x', 1, d'2024-01-01T00:00:00Z']",
  "person:{ a: 1, b: [2] }",
  "person:`8`",
  "person:9007199254740993",
  "person:1..5",
  "⟨ta ble⟩:1",
  "type::table('person')",
  "(1.5, 2.5)",
  "{ type: 'LineString', coordinates: [[1, 2], [3, 4]] }",
  "{ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }",
  "{ type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] }",
  "{ type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [1, 2] }] }",
  "<set>[1, 1, 2]",
  "1..5",
  "1..=5",
  "1>..5",
  "..",
  "'a'..'b'",
  "[1, [2, [NONE, NULL]]]",
  "<regex>'a.*b'",
  "|$v| $v + 1",
  'f"b:/one"',
  '{ "a b": 1, id: person:1, "": 2, "__proto__": 3 }',
  "'x\\u0000y'",
  "'\u{1f600}'",
  "p:['it\\'s', \"a\\\"b\", NONE, NULL, 1.5, 1.0f, 2dec, true, 1h30m, b'00ff', p:1, [1], { a: 1, `b c`: 2 }, 'a\\nb', 1..3]",
];
const VALUES_OF_4 = [
  "1u8",
  "-1i16",
  "1.5f32",
  "1.5f16",
  "18446744073709551615u64",
  "<date>'2024-02-03'",
  "<time>'10:11:12.123456'",
  "<timestamp>'2024-02-03T10:11:12.123456789'",
  "<interval>'1 month 2 days'",
  "1.50bigdecimal",
  "<bigdecimal>'123456789012345678901234567890.123456789012345678901234567890'",
];

/** Shapes of an answer and ways to fail, each a text of its own. */
const ANSWERS = [
  "SELECT * FROM person",
  "SELECT * FROM ONLY person:1",
  "SELECT * FROM nothing",
  "LET $x = 1; SELECT * FROM loose; RETURN $x",
  "RETURN 1; THROW 'stopped'; RETURN 3",
  "BEGIN; RETURN 1; THROW 'stopped'; RETURN 3; COMMIT",
  "BEGIN; RETURN 1; COMMIT",
  "SELECT x, 1 / y.len() FROM loose",
  "SELECT * FROM none",
  "SELECT fn::none() FROM person",
  "SELECT math::sqrt('a')",
  "CREATE person:1 CONTENT { name: 'a', tags: [], addr: { city: 'c' } }",
  "CREATE person:3 SET name = ''",
  "SELECT * FROM x x",
  "RETURN 1;\nRETURN 'ü' x",
  "SELECT 'a",
  "SLEEP 2s TIMEOUT 1ms",
  "SELECT sleep(1s) FROM person TIMEOUT 1ms",
  "RETURN array::repeat({ a: 1 }, 3)",
];
const ANSWERS_OF_4 = [
  "BEGIN READ ONLY;\nRETURN 1\n;COMMIT",
  "BEGIN READ ONLY;\nCREATE loose:9\n;COMMIT",
  "BEGIN READ ONLY;\nRETURN 1; THROW 'stopped'\n;COMMIT",
];

const HELD_BACK = new Set(["hash", "key", "nodes"]);
/** What differs from run to run and is read by nothing. */
const LEFT_OUT = new Set(["query_id", "stats"]);

/** A message as JSON keeps it: bytes in Base64 and numbers JSON has no form for as their name, which encode the same. */
function kept(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0)))
    return Object.is(value, -0) ? "-0" : String(value);
  if (Array.isArray(value)) return value.map(kept);
  if (typeof value !== "object" || value === null) return value;
  const { key, value: held } = value as { readonly key?: unknown; readonly value?: unknown };
  // What a user signs in with, and the names of the nodes of this run, are no answer a test reads.
  if (typeof key === "string" && HELD_BACK.has(key) && typeof held === "object") {
    const list = key === "nodes";
    return {
      key,
      value: list
        ? { value: "array", array: { values: [{ value: "string", string: "node" }] } }
        : { value: "string", string: "held back" },
    };
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, each]) => (LEFT_OUT.has(name) ? [] : [[name, kept(each)] as const])),
  );
}

interface Between {
  readonly port: number;
  as: string;
  taken(): Captured[];
  close(): void;
}

/** A server that forwards the two calls the package makes to `port` on this machine, and notes every text. */
async function between(port: number): Promise<Between> {
  const services = allowlistedServices();
  const Made = makeClientConstructor(services, "SurrealDBService");
  const client: Client = new Made(`127.0.0.1:${port}`, credentials.createInsecure(), {
    "grpc.max_receive_message_length": -1,
  });
  const calls = client as unknown as {
    GetCapabilities(
      request: object,
      metadata: Metadata,
      done: (error: ServiceError | null, answer: object) => void,
    ): void;
    Query(request: object, metadata: Metadata): NodeJS.EventEmitter;
  };
  const found = new Map<string, Captured>();
  const server = new GrpcServer({ "grpc.max_send_message_length": -1 });
  const place: { as: string } = { as: "root" };
  const metadataOf = (from: Metadata): Metadata => {
    const metadata = new Metadata();
    for (const [name, value] of Object.entries(from.getMap())) {
      if (name === "authorization" || name.startsWith("surreal-")) metadata.set(name, value);
    }
    return metadata;
  };
  server.addService(services, {
    GetCapabilities: (call: ServerUnaryCall<object, object>, done: sendUnaryData<object>): void =>
      calls.GetCapabilities(call.request, metadataOf(call.metadata), (error, answer) => done(error, answer)),
    Query: (call: ServerWritableStream<{ readonly query: string }, object>): void => {
      const map = call.metadata.getMap();
      const [namespace, database] = [map["surreal-ns"], map["surreal-db"]] as (string | undefined)[];
      const one = {
        as: place.as,
        text: call.request.query,
        ...(namespace === undefined ? {} : { namespace }),
        ...(database === undefined ? {} : { database }),
      };
      const frames: WireResponse[] = [];
      const note = (more: object = {}) =>
        void found.set(JSON.stringify(one), { ...one, frames: kept(frames) as WireResponse[], ...more });
      const answer = calls.Query(call.request, metadataOf(call.metadata));
      answer.on("data", (message: WireResponse) => {
        frames.push(message);
        call.write(message);
      });
      answer.on("error", ({ code, details }: ServiceError) => {
        note({ status: { code, details } });
        call.emit("error", { code, details });
      });
      answer.on("end", () => {
        if (!found.has(JSON.stringify(one))) note();
        call.end();
      });
    },
  });
  const own = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound),
    ),
  );
  return {
    port: own,
    get as() {
      return place.as;
    },
    set as(name) {
      place.as = name;
    },
    taken: () =>
      [...found.values()].sort((one, other) =>
        JSON.stringify([one.as, one.namespace, one.database, one.text]) <
        JSON.stringify([other.as, other.namespace, other.database, other.text])
          ? -1
          : 1,
      ),
    close: () => {
      server.forceShutdown();
      client.close();
    },
  };
}

const quietly = async (work: Promise<unknown> | undefined): Promise<void> => {
  // A refusal is an answer the fixture keeps.
  await work?.catch(() => undefined);
};

/** Everything the host asks of an object tree, its sources, the panels and the checks. */
async function browse(session: Session, databases: readonly string[], names: readonly string[]): Promise<void> {
  const tree = (request: object) => quietly(impl.objects?.tree?.(session, request as never, callContext()));
  /* oxlint-disable no-await-in-loop -- one request after the other, as a person opens the tree. */
  await tree({ action: "containers" });
  await tree({ action: "containers", parent: ["shop"] });
  for (const database of databases) {
    const container = ["shop", database];
    await tree({ action: "count", container });
    for (const kind of ["table", "relation", "view", "function"]) {
      await tree({ action: "list", container, kind });
      await tree({ action: "describeMany", container, kind });
    }
  }
  const objects: readonly (readonly [string, string, string])[] = [
    ...["person", "loose", "calls", "asks", "hidden", "nothing", "gone"].map(
      (name) => ["live", "table", name] as const,
    ),
    ["live", "relation", "knows"],
    ["live", "view", "adult"],
    ["live", "function", "fn::greet"],
    ["live", "function", "fn::deep::er"],
    ["live", "function", "fn::gone"],
    ...names.map((name) => [name, "table", name] as const),
  ];
  for (const [database, kind, name] of objects) {
    const path = ["shop", database, name];
    await tree({ action: "describe", path, kind });
    await quietly(impl.objects?.source?.(session, { path, kind }, callContext()));
  }
  await quietly(impl.monitoring?.panel?.(session, { panel: "overview" } as never, callContext()));
  await quietly(impl.testConnection?.check?.(session, callContext()));
  await quietly(impl.health(session, callContext()));
  /* oxlint-enable no-await-in-loop */
}

/** The users the seed defines, by the name a capture is kept under. */
const USERS = Object.freeze({
  root: {},
  "root viewer": { user: "rootviewer", password: "viewer" },
  "namespace editor": { user: "nseditor", password: "editor", signIn: "namespace" },
  "database viewer": { user: "dbviewer", password: "viewer", signIn: "database" },
});

function write(server: Server, name: string, captures: readonly Captured[]): void {
  const lines = `[\n${captures.map((each) => ` ${JSON.stringify(each)}`).join(",\n")}\n]\n`;
  for (const secret of [server.password, "$argon2", "PRIVATE"]) {
    if (lines.includes(secret)) throw new Error("an answer holds what a user signs in with");
  }
  const folder = join(import.meta.dir, "..", "fixtures", `surrealdb-${server.version}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${name}.json`), lines);
}

export async function capture(server: Server): Promise<void> {
  const newer = Number(server.version.split(".")[0]) >= 4;
  /* oxlint-disable no-await-in-loop -- one text after the other, so each is kept with what it was answered. */
  const tree = await between(server.port);
  try {
    for (const [as, fields] of Object.entries(USERS)) {
      tree.as = as;
      const own = {
        ...connectionTo(tree.port, { database: "shop", schema: "live", user: server.user, password: server.password }),
        ...fields,
      };
      const session = await openOn(tree.port, own, { readOnly: true });
      await browse(session, as === "root" ? ["live", "empty", ...NAMES] : ["live"], as === "root" ? NAMES : []);
      await impl.close(session, callContext());
    }
    write(server, "tree", tree.taken());
  } finally {
    tree.close();
  }
  const answers = await between(server.port);
  try {
    const { user, password } = server;
    const session = await openOn(answers.port, { database: "shop", schema: "live", user, password });
    const texts = [
      ...[...VALUES, ...(newer ? VALUES_OF_4 : [])].map((value) => `RETURN ${value}`),
      ...ANSWERS,
      ...(newer ? ANSWERS_OF_4 : []),
    ];
    for (const statement of texts) {
      await quietly(
        impl.console.execute(session, { statement, page: { unlimited: true } }, callContext()).then(async (answer) => {
          for (const source of answer.results) {
            while (!(await source.next({ maxRows: 1_000, maxBytes: 1_000_000, measure: () => 1 })).done);
            await source.close();
          }
        }),
      );
    }
    await impl.close(session, callContext());
    write(server, "answers", answers.taken());
  } finally {
    answers.close();
  }
  /* oxlint-enable no-await-in-loop */
}
