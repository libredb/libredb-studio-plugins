/** A server as the live checks ask it themselves, beside the package: over a connection of its own for each request. */
import { request } from "node:http";

export interface Told {
  readonly status: number;
  readonly text: string;
}

export interface Server {
  /** Sends a body as it is. */
  ask(body: string): Promise<Told>;
  /** Carries out an operation, and fails where it is refused. */
  op(operation: string, more?: object): Promise<unknown>;
  sql(statement: string): Promise<readonly Record<string, unknown>[]>;
}

export const ADMIN = "admin";

/** The server on `port` of this machine, asked as its super user. */
export function serverAt(port: number, password: string): Server {
  const ask: Server["ask"] = (body) =>
    new Promise((resolve, reject) => {
      const headers = { "content-type": "application/json" };
      const auth = `${ADMIN}:${password}`;
      const options = { host: "127.0.0.1", port, method: "POST", path: "/", headers, auth, agent: false };
      const sent = request(options, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("error", reject);
        answer.on("end", () =>
          resolve({ status: answer.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }),
        );
      });
      sent.setTimeout(30_000, () => sent.destroy(new Error("the server did not answer")));
      sent.on("error", reject);
      sent.end(body);
    });
  const op: Server["op"] = async (operation, more = {}) => {
    const { status, text } = await ask(JSON.stringify({ operation, ...more }));
    if (status !== 200) throw new Error(`${operation} was answered ${status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  return {
    ask,
    op,
    sql: async (sql) => (await op("sql", { sql })) as Record<string, unknown>[],
  };
}
