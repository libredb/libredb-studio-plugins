/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to a real one and
 * writes down what it answers. The ids of tokens and nodes are replaced by one that names nothing.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CapturedAnswer, everyCall, FIXTURES, keyOf, type Who, WHO } from "../helpers/captured";
import { consulServer } from "../helpers/consul-server";
import { callContext, openContext, served } from "../helpers/served";
import { agentAt } from "./agent";
import type { Tokens } from "./seed";

const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
const NO_ID = "00000000-0000-0000-0000-000000000000";
const READ_HEADERS = ["x-consul-default-acl-policy", "x-consul-results-filtered-by-acls"];

export async function capture(version: string, port: number, tokens: Tokens): Promise<void> {
  const known: Readonly<Record<Who, string>> = { ...tokens, unknown: randomUUID(), nobody: "" };
  const all: Partial<Record<Who, Record<string, CapturedAnswer>>> = {};
  for (const who of WHO) {
    const real = agentAt(port, known[who]);
    const answers: Record<string, CapturedAnswer> = {};
    // oxlint-disable-next-line no-await-in-loop -- one token after another.
    const server = await consulServer();
    server.take = async (request) => {
      const [method = "", target = ""] = request.target.split(" ");
      const { status, headers, body } = await real.ask(method, target, request.text === "" ? undefined : request.text);
      const kept = READ_HEADERS.flatMap((name) => (headers[name] === undefined ? [] : [[name, String(headers[name])]]));
      const answer = {
        status,
        headers: Object.fromEntries(kept) as Record<string, string>,
        body: String(body).replaceAll(ID, NO_ID),
      };
      answers[keyOf(request)] = answer;
      return answer;
    };
    const provider = served();
    const context = openContext(server.port, { connection: { password: known[who] } });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const opened = await provider.open(context).catch(() => undefined);
    if (opened !== undefined) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await everyCall(provider, opened.handle, who);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await provider.close(opened.handle, callContext());
    }
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await server.close();
    all[who] = answers;
  }
  const directory = join(FIXTURES, `consul-${version}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify(all, null, 2)}\n`);
}
