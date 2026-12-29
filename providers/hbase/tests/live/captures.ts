/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to a real one and
 * writes down what it answers. What names the machine is replaced: its host, the start of its servers and its system.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CapturedAnswer, everyCall, FIXTURES, keyOf } from "../helpers/captured";
import { hbaseServer } from "../helpers/hbase-server";
import { callContext, openContext, served } from "../helpers/served";
import type { Server } from "./server";

/** The trace of a refusal is not read by the package, and is left out. */
const cleaned = (status: number, body: string): string =>
  status === 200
    ? body
        .replaceAll(/"(name|location)":"[\w.-]+:(\d+)"/g, '"$1":"region-server.example:$2"')
        .replaceAll(/"startCode":\d+/g, '"startCode":1')
        .replaceAll(/"OS":"[^"]*"/g, '"OS":"Linux"')
    : "";

export async function capture(version: string, real: Server): Promise<void> {
  const answers: Record<string, CapturedAnswer> = {};
  const server = await hbaseServer();
  server.take = async (request) => {
    const [method = "", target = ""] = request.target.split(" ");
    const { status, body } = await real.ask(method, target, request.text === "" ? undefined : request.text);
    const answer = { status, body: cleaned(status, body) };
    answers[keyOf(request)] = answer;
    return answer;
  };
  const provider = served();
  const { handle } = await provider.open(openContext(server.port));
  await everyCall(provider, handle);
  await provider.close(handle, callContext());
  await server.close();
  const directory = join(FIXTURES, `hbase-${version}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify(answers, null, 2)}\n`);
}
