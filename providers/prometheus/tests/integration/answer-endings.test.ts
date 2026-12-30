/**
 * How a query ends whose answer is still coming, through the served record and the SDK's own transport over a real
 * socket: a stop, a close and an answer that breaks off each end the query with their own word and let its connection
 * go at once, and the session goes on with its next query. An agent's read is refused only once it is known whole.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { AGENT_STATEMENTS, refusalOf, servedProvider } from "../helpers/served";
import { closeAll, eventually, httpListener } from "../helpers/listeners";

afterEach(closeAll);

const OPENING = '{"status":"success","data":{"resultType":"matrix","result":[{"metric":{},"values":[[1,"2"]]},';

/** A server whose queries answer `up` whole and begin any other answer, and leave it open. */
async function server() {
  const ends: (() => void)[] = [];
  let begun = 0;
  let closed = 0;
  const listener = await httpListener((request, response, body) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url !== "/api/v1/query") {
      response.end('{"status":"success","data":{"version":"3.13.3"}}');
    } else if (new URLSearchParams(body).get("query") === "up") {
      response.end('{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[1,"7"]}]}}');
    } else {
      response.on("close", () => {
        closed += 1;
      });
      response.write(OPENING, () => {
        begun += 1;
      });
      ends.push(() => response.destroy());
    }
  });
  const provider = servedProvider({ connection: { host: "127.0.0.1", port: listener.port } }, undefined);
  await provider.connect();
  return { provider, ends, begun: () => begun, closed: () => closed };
}

/** The refusal `query` ended with. */
const refused = (query: Promise<unknown>) =>
  query.then(
    () => {
      throw new Error("the query answered where it should have failed");
    },
    (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : refusalOf(error)),
  );

describe("a query whose answer is still coming", () => {
  test("is stopped by its run id, and four that were stopped leave every slot free", async () => {
    const { provider, begun, closed } = await server();
    const queries = [1, 2, 3, 4].map((run) => refused(provider.query("load[1h]", `run-${run}`)));
    await eventually(() => begun() === 4, "four answers begin");

    for (const run of [1, 2, 3, 4]) {
      // oxlint-disable-next-line no-await-in-loop -- one stop after the other.
      expect(await provider.cancelQuery(`run-${run}`)).toBe(true);
    }

    for (const said of await Promise.all(queries)) expect(said).toBe("QueryCancelledError: The request was cancelled");
    await eventually(() => closed() === 4, "the four connections close");
    expect((await provider.query("up")).rows.map((row) => row["value"])).toEqual([7]);
    await provider.disconnect();
  });

  test("ends with its session, whose close lets the connection go", async () => {
    const { provider, begun, closed } = await server();
    const query = refused(provider.query("load[1h]"));
    await eventually(() => begun() === 1, "the answer begins");

    await provider.disconnect();

    expect(await query).toBe("QueryCancelledError: The request was cancelled");
    await eventually(() => closed() === 1, "the connection closes");
  });

  test("is counted whole for an agent, whose refusal names every byte of a histogram no console result shows", async () => {
    // 1,200,000 buckets are 18 MiB in one point, past the 16 MiB a console's result is held to.
    const histogram = `{"count":"3","sum":"1.5","buckets":[${Array(1_200_000).fill('[0,"1","2","3"]').join(",")}]}`;
    const listener = await httpListener((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        request.url === "/api/v1/query"
          ? `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{},"histograms":[[1,${histogram}]]}]}}`
          : '{"status":"success","data":{"version":"3.13.3"}}',
      );
    });
    const provider = servedProvider(
      { connection: { host: "127.0.0.1", port: listener.port }, policy: AGENT_STATEMENTS },
      undefined,
    );
    await provider.connect();
    const bytes = `[{"timestamp":"1970-01-01T00:00:01.000Z","value":${histogram}}]`.length;

    const said = await refused(
      provider.queryReadOnly("load[1h]", { statementTimeoutMs: 30_000, maxResultRows: 10, maxResultBytes: 1000 }),
    );

    expect(said).toBe(`ByteBudgetRefusal: Read-only execution exceeded the byte budget: ${bytes} bytes > 1000 allowed`);
    await provider.disconnect();
  });

  test("fails where the connection breaks off, and shows none of the series that came", async () => {
    const { provider, ends, begun } = await server();
    const query = refused(provider.query("load[1h]"));
    await eventually(() => begun() === 1, "the answer begins");

    ends[0]?.();

    expect(await query).toStartWith("ConnectionError: ");
    expect((await provider.query("up")).rows).toHaveLength(1);
    await provider.disconnect();
  });
});
