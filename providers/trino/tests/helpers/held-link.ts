/**
 * A cancel and an abort of a statement whose first link is on its way, for the live scripts: through a proxy 20 ms away
 * from the package, since on the loopback alone a statement is ended before it did anything.
 *
 * The first link either never leaves the package, held at its lookup on a connection the proxy closed behind the
 * submission, or it was sent and its answer is held on the way back. The first must leave the statement unasked for and
 * its table empty, the second must leave nothing running.
 */
import http from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { SocketEgress } from "@libredb/provider-sdk/calls";

/** One way, in milliseconds. */
const LAG_MS = 20;

/** A name, since a runtime looks no address up. */
const HOST = "held.test";

/** How many runs each order has. */
const RUNS = 5;

/** How long the cluster is given to end them: Presto answers the first link a second time within a second. */
const ENDED_AFTER_MS = 1600;

const ORDERS = ["abort, then cancel", "cancel, then abort", "abort alone"] as const;

interface Session {
  execute(statement: string, runId: string, signal: AbortSignal): Promise<unknown>;
  cancel(runId: string): Promise<{ readonly cancelled: boolean }>;
  close(): Promise<void>;
}

interface Live {
  /** The coordinator's own port. */
  readonly port: number;
  /** A session on `address`, whose sockets are looked up by `egress`. */
  open(address: { readonly host: string; readonly port: number }, egress: SocketEgress): Promise<Session>;
  /** The rows of a statement on a session of the script's own. */
  rows(statement: string): Promise<readonly (readonly unknown[])[]>;
  /** The schema the table of the writes is made in. */
  readonly schema: string;
}

/** Where the first link of the marked statement is held. */
type Place = "at its lookup" | "with its answer";

function heldProxy(port: number) {
  let place: Place | undefined;
  /** The id of the marked statement, once it was submitted. */
  let marked: string | undefined;
  let links = 0;
  /** Whether the first lookup behind the submission, which is the first link's, was held. */
  let isLookupHeld = false;
  let reached = Promise.withResolvers<void>();
  let released = Promise.withResolvers<void>();
  const server = http.createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const body = Buffer.concat(parts);
      const isSubmission = request.method === "POST" && body.includes("held_link");
      const isLink = request.method === "GET" && marked !== undefined && request.url!.includes(marked);
      if (isLink) links += 1;
      const isHeld = isLink && links === 1 && place === "with its answer";
      const forward = async (): Promise<void> => {
        await sleep(LAG_MS);
        const { headers, method, url: path } = request;
        const answer = await new Promise<http.IncomingMessage>((resolve, reject) => {
          const sent = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, resolve);
          sent.on("error", reject);
          sent.end(body);
        });
        const back: Buffer[] = [];
        for await (const part of answer) back.push(part as Buffer);
        const text = Buffer.concat(back);
        if (isSubmission) marked = (JSON.parse(text.toString()) as { id: string }).id;
        if (isHeld) {
          reached.resolve();
          await released.promise;
        }
        await sleep(LAG_MS);
        const { connection: _connection, "transfer-encoding": _encoding, ...kept } = answer.headers;
        response.writeHead(answer.statusCode!, {
          ...kept,
          "content-length": text.length,
          ...(isSubmission && place === "at its lookup" ? { connection: "close" } : {}),
        });
        response.end(text);
      };
      forward().catch(() => response.destroy());
    });
  });
  const lookup = ((_host: string, options: { all?: boolean }, callback: (...answer: unknown[]) => void) => {
    const answer = (): void => {
      if (options.all === true) callback(null, [{ address: "127.0.0.1", family: 4 }]);
      else callback(null, "127.0.0.1", 4);
    };
    if (marked === undefined || place !== "at its lookup" || isLookupHeld) {
      answer();
      return;
    }
    isLookupHeld = true;
    reached.resolve();
    void released.promise.then(answer);
  }) as LookupFunction;
  return {
    egress: { lookup: () => lookup } satisfies SocketEgress,
    listen: () =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
      }),
    /** Holds the first link of the next marked statement at `where`, and answers when it is there. */
    hold(where: Place): Promise<void> {
      place = where;
      marked = undefined;
      links = 0;
      isLookupHeld = false;
      reached = Promise.withResolvers<void>();
      released = Promise.withResolvers<void>();
      return reached.promise;
    },
    release: () => released.resolve(),
    /** How often the links of the marked statement were asked for. */
    links: () => links,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function cancelOnHeldLink({ port, open, rows, schema }: Live): Promise<void> {
  const proxy = heldProxy(port);
  const table = `${schema}.held_rows`;
  await rows(`CREATE TABLE ${table} (a bigint)`);
  const session = await open({ host: HOST, port: await proxy.listen() }, proxy.egress);
  const cancelled = async (order: (typeof ORDERS)[number], place: Place, statement: string): Promise<number> => {
    const caller = new AbortController();
    const held = proxy.hold(place);
    const run = session.execute(statement, "held", caller.signal).then(
      () => "answered",
      () => "failed",
    );
    await held;
    // The request is handed its socket a turn after the lookup was asked.
    await sleep(3);
    if (order !== "cancel, then abort") caller.abort();
    const told = order === "abort alone" ? undefined : session.cancel("held");
    if (order === "cancel, then abort") caller.abort();
    // The lookup stays held until the run is over, so that a link which reaches the proxy was asked for again.
    const isOver = Promise.all([run, told]);
    if (place === "with its answer") proxy.release();
    const [became, answer] = await isOver;
    proxy.release();
    if (became !== "failed") throw new Error(`${order}, held ${place}: the run was ${became}`);
    if (answer?.cancelled === false) throw new Error(`${order}, held ${place}: the cancel was not answered as done`);
    return proxy.links();
  };
  try {
    for (const order of ORDERS) {
      for (let at = 0; at < RUNS; at++) {
        // oxlint-disable-next-line no-await-in-loop -- one statement at a time is held.
        const links = await cancelled(order, "at its lookup", `INSERT INTO ${table} VALUES ${at} -- held_link`);
        if (links > 0) throw new Error(`${order}: a link that never left was asked for ${links} times`);
        const slow =
          "SELECT count(*) FROM tpch.sf1.lineitem a CROSS JOIN (SELECT * FROM tpch.tiny.lineitem LIMIT 1500) b " +
          "WHERE (a.orderkey * b.orderkey) % 7 = 3 -- held_link";
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await cancelled(order, "with its answer", slow);
      }
    }
    await sleep(ENDED_AFTER_MS);
    const written = await rows(`SELECT count(*) FROM ${table}`);
    if (Number(written[0]?.[0]) !== 0) throw new Error(`writes that never left wrote ${written[0]?.[0]} rows`);
    // The text is put together there, so that this statement does not find itself.
    const left = await rows(
      "SELECT query_id FROM system.runtime.queries WHERE query LIKE '%-- held' || '_link%' " +
        "AND state NOT IN ('FINISHED', 'FAILED')",
    );
    if (left.length > 0) throw new Error(`${left.length} statements run on`);
  } finally {
    await session.close();
    proxy.close();
    await rows(`DROP TABLE ${table}`);
  }
}
