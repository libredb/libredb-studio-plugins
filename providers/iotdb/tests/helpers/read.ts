/** The package's own statements answered in the test's process: from the captures of a version, or by hand. */
import { type Dialect, readConnectionOptions } from "../../src/connection-options";
import { connectionError } from "../../src/errors";
import { type Reader, readerOf, type WholeAnswer } from "../../src/reads";
import { openSession } from "../../src/session";
import { replayed } from "./captures";
import { SIGN_IN } from "./credentials";
import { loopbackEgress } from "./egress";
import { fakeIotdb } from "./fake-iotdb";

/** Does `work` over what a server of `version` was captured to answer. */
export async function overCaptures<T>(
  version: string,
  dialect: Dialect,
  work: (read: Reader) => Promise<T>,
): Promise<T> {
  const server = await fakeIotdb({ version, answer: (sql) => replayed(version, dialect, sql) });
  try {
    const engine = dialect === "tree" ? "iotdb" : "iotdbtable";
    const connection = { host: "127.0.0.1", port: server.port, ...SIGN_IN };
    const options = readConnectionOptions({ engine, connection });
    const session = await openSession(options, loopbackEgress(), AbortSignal.timeout(5_000));
    const answer = await work(readerOf(session, "ms", 5_000));
    session.end(connectionError("The test is over."));
    return answer;
  } finally {
    await server.close();
  }
}

/** A reader that answers each statement what `answer` hands it, and keeps what it was asked. */
export function scripted(answer: (sql: string) => WholeAnswer | Error): Reader & { readonly asked: string[] } {
  const asked: string[] = [];
  const answerTo = (sql: string): WholeAnswer => {
    asked.push(sql);
    const found = answer(sql);
    if (found instanceof Error) throw found;
    return found;
  };
  return {
    asked,
    async whole(sql, most) {
      const found = answerTo(sql);
      if (found.rows.length > most) throw new Error(`more than ${most} rows for ${sql}`);
      return found;
    },
    async each(sql, take) {
      const { columns, rows } = answerTo(sql);
      const places = new Map(columns.map((name, at) => [name, at]));
      for (const row of rows) take(row, places);
    },
  };
}
