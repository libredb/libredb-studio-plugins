/** A node as the live checks ask it themselves, beside the package: over a connection of its own for each request. */
import { request } from "node:http";
import { request as requestOverTls } from "node:https";

export interface Told {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly text: string;
}

export interface Node {
  ask(method: string, target: string, body?: string): Promise<Told>;
  /** The rows of a read. */
  query(sql: string): Promise<readonly (readonly unknown[])[]>;
  /** Carries out each statement, and fails where one is refused. */
  execute(...statements: string[]): Promise<void>;
  /** What the node says of itself. */
  status(): Promise<Record<string, unknown>>;
}

/** What a node that speaks TLS is asked with. */
export interface Tls {
  readonly ca: string;
  readonly cert: string;
  readonly key: string;
}

/** The node on `port` of this machine, asked as the user with every right where `password` is given. */
export function nodeAt(port: number, password?: string, tls?: Tls): Node {
  const sign = password === undefined ? {} : { auth: `all:${password}` };
  const ask: Node["ask"] = (method, path, body) =>
    new Promise((resolve, reject) => {
      const headers = { "content-type": "application/json" };
      const options = { host: "127.0.0.1", port, method, path, headers, agent: false, ...sign, ...tls };
      const sent = (tls === undefined ? request : requestOverTls)(options, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("error", reject);
        answer.on("end", () => {
          const { statusCode: status = 0, headers: told } = answer;
          resolve({ status, headers: told, text: Buffer.concat(parts).toString("utf8") });
        });
      });
      sent.setTimeout(30_000, () => sent.destroy(new Error("the node did not answer")));
      sent.on("error", reject);
      sent.end(body);
    });
  /** The results of a request, or the first error among them. */
  const results = async (target: string, statements: readonly string[]) => {
    const { status, text } = await ask("POST", target, JSON.stringify(statements));
    if (status !== 200) throw new Error(`the node answered ${status}: ${text.slice(0, 200)}`);
    const { results: told = [], error } = JSON.parse(text) as {
      results?: { error?: string; values?: unknown[][] }[];
      error?: string;
    };
    const refused = error ?? told.find((one) => one.error !== undefined)?.error;
    if (refused !== undefined) throw new Error(refused);
    return told;
  };
  return {
    ask,
    query: async (sql) => (await results("/db/query?level=strong", [sql]))[0]?.values ?? [],
    execute: async (...statements) => void (await results("/db/execute", statements)),
    status: async () => JSON.parse((await ask("GET", "/status")).text) as Record<string, unknown>,
  };
}
