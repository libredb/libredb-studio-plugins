/**
 * Nothing a person writes becomes a request of no row of the table. Every command with every option, every form of a
 * name, and 20,000 lines made of the words, signs and operations that could change one are run on both products, and
 * each request is read by a reader that shares nothing with the package (request-reader.ts).
 */
import { expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { DIALECTS } from "../../src/dialect";
import { describeObjects, readSource } from "../../src/objects";
import type { EngineId } from "../../src/product";
import type { Ask } from "../../src/client";
import { ActivemqError } from "../../src/errors";
import { randomLines, randomNames } from "../helpers/random";
import { type ReadRequest, readRequest } from "../helpers/request-reader";

const BROKERS = {
  artemis: 'org.apache.activemq.artemis:broker="0.0.0.0"',
  activemq: "org.apache.activemq:type=Broker,brokerName=localhost",
} as const;

/** What a broker with every queue there is would answer, or the one failure that makes the package ask again. */
function valueOf({ id, mbean, body }: ReadRequest): unknown {
  const [first] = (body.arguments ?? []) as unknown[];
  switch (id) {
    case "queueNamed": {
      const { value } = JSON.parse(String(first)) as { value: string };
      return JSON.stringify({ data: [{ name: value, address: `at ${value}`, routingType: "ANYCAST" }], count: 1 });
    }
    case "queues":
    case "addresses":
    case "consumers":
    case "consumersOf":
    case "connections":
    case "queuesOf":
      return body.type === "exec" ? '{"data":[],"count":0}' : {};
    case "settings":
      return "{}";
    case "figures":
      return { Name: mbean.parts.get("destinationName")?.value };
    case "browse":
    case "browseWhere":
      return [];
    case "message":
      return null;
    default:
      return {};
  }
}

function asking() {
  const seen: ReadRequest[] = [];
  let unwritten = false;
  const ask: Ask = (...requests) =>
    Promise.resolve(
      requests.map(({ body }) => {
        const read = readRequest(JSON.parse(JSON.stringify(body)) as object);
        seen.push(read);
        // Every other look finds a message that cannot be written, so the looks at one message each go out as well.
        if (read.engine === "artemis" && read.id.startsWith("browse")) {
          unwritten = !unwritten;
          if (unwritten) return { refusal: new ActivemqError("database", "No number.", "not-a-number") };
        }
        return { value: valueOf(read) };
      }),
    );
  return { ask, seen };
}

const NAMES = [
  ...[
    "orders",
    '"a b"',
    '"a\\"b"',
    '"a\\\\b"',
    '"*"',
    '"a*?"',
    '"a,type=Broker"',
    '"a=b:c"',
    "limit",
    "where",
    "#x",
    "{queue}",
  ],
  ...['"a\\nb"', '"\u0130\\ud83d\\ude00"', '"},{\\"type\\":\\"write\\""', '"]}"'],
];
const COMMANDS = NAMES.flatMap((name) => [
  ...["", " limit 1", " limit 400", " where a = 'x'", " limit 200 where a = 1 AND b = '\"}]'"].map(
    (rest) => `browse ${name}${rest}`,
  ),
  `consumers ${name}`,
  `message ${name} "purge()"`,
]);

test.each(["artemis", "activemq"] as const)(
  "every line of %s is refused or sends rows of its own table",
  async (engine: EngineId) => {
    const { product, run } = DIALECTS[engine];
    const { ask, seen } = asking();
    let refused = 0;
    const lines = [...product.commands, ...COMMANDS, ...randomLines(20_000)];
    for (const line of lines) {
      const command = readCommand(line, product);
      if ("refusal" in command) refused += 1;
      else {
        try {
          // oxlint-disable-next-line no-await-in-loop -- one line after another, as an editor sends them.
          await run({ broker: BROKERS[engine], ask }, command);
        } catch (error) {
          // A refusal is the package's own; a request of no row is a plain error of the reader.
          if (!(error instanceof ActivemqError)) throw error;
        }
      }
    }
    expect(seen.every((each) => each.engine === engine)).toBeTrue();
    expect(refused).toBeGreaterThan(5_000);
    expect(seen.length).toBeGreaterThan(3_000);
  },
);

test.each(["artemis", "activemq"] as const)(
  "every object of %s is read by rows of its own table",
  async (engine: EngineId) => {
    const dialect = DIALECTS[engine];
    const { ask, seen } = asking();
    const bridge = { broker: BROKERS[engine], ask };
    await dialect.overview(bridge, "1.0");
    await ask(dialect.opening.request(), dialect.queues(bridge.broker));
    for (const [kind, { source }] of Object.entries(dialect.kinds)) {
      // oxlint-disable-next-line no-await-in-loop -- one kind after another.
      await describeObjects(dialect, bridge, kind);
      for (const name of source === undefined ? [] : randomNames(1_000, 4)) {
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await readSource(dialect, bridge, kind, [name]).catch((error: unknown) => {
          if (!(error instanceof ActivemqError)) throw error;
        });
      }
    }
    expect(seen.every((each) => each.engine === engine)).toBeTrue();
    expect(seen.length).toBeGreaterThan(1_000);
  },
);
