/**
 * The child a test starts under Node with a small heap: eight of the agent's reads at once, each on a session of its own
 * as another person's connection has one, and each of one document that takes about 20 MB as values. It prints how many
 * characters of text each was answered as a line of JSON. Its argument is the path of the database file to make.
 *
 * It calls the package itself. The `serve` of ./served.ts copies every value a few times on its way.
 */
import { encodedRowBytes } from "@libredb/provider-sdk/calls";
import { duckdbProviderImpl } from "../../src/provider";
import { AGENT_STATEMENTS, callContext, NPM_DRIVER, openContext } from "./served";

const [file] = process.argv.slice(2);
const provider = duckdbProviderImpl({ loadDriver: NPM_DRIVER });
const document = `('[' || repeat('{"34":1},', 59999) || '{"34":1}]')::JSON::VARIANT`;

const editor = await provider.open(openContext(file!));
await provider.console.execute(
  editor.handle,
  { statement: `CREATE TABLE t AS SELECT ${document} AS v`, page: { unlimited: true } },
  callContext(),
);
await provider.close(editor.handle, callContext());

const agents = await Promise.all(
  Array.from({ length: 8 }, () => provider.open(openContext(file!, { policy: AGENT_STATEMENTS }))),
);
const answered = await Promise.all(
  agents.map(async ({ handle }) => {
    const request = { statement: "SELECT v FROM t", readOnly: { budget: { maxRows: 100, maxBytes: 2 ** 20 } } };
    const answer = await provider.console.execute(handle, { ...request, page: { unlimited: true } }, callContext());
    const { rows } = await answer.results[0]!.next({ maxRows: 500, maxBytes: 2 ** 20, measure: encodedRowBytes });
    return JSON.stringify(rows).length;
  }),
);
process.stdout.write(JSON.stringify(answered), () => process.exit(0));
