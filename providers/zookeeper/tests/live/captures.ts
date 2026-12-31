/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to a real one and
 * writes down what it answers, byte for byte. The hash of a password is replaced by one of the same length.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Captured, everyCall, FIXTURES, keyOf } from "../helpers/captured";
import { callContext, openContext, served } from "../helpers/served";
import { reply, zookeeperServer } from "../helpers/zookeeper-server";
import { openWriter, word } from "./writer";

const SESSION = new Set(["auth", "sasl", "ping", "close"]);
/** A digest entry's hash: 20 bytes in base64. */
const HASH = /(?<=ann:)[A-Za-z0-9+/]{27}=/g;
const NO_HASH = `${"A".repeat(27)}=`;

export async function capture(version: string, port: number): Promise<void> {
  const real = await openWriter(port);
  const state = await word(port, "srvr");
  const answers: Record<string, Captured["answers"][string]> = {};
  const server = await zookeeperServer({
    state,
    async answers(sent) {
      if (SESSION.has(sent.name)) return "usual";
      const { code, record } = await real.send(sent.bytes);
      const kept = Buffer.from(record.toString("latin1").replaceAll(HASH, NO_HASH), "latin1");
      answers[keyOf(sent)] = { code, record: kept.toString("hex") };
      return reply(sent.xid, code, kept);
    },
  });
  const provider = served();
  const { handle } = await provider.open(openContext(server.port));
  await everyCall(provider, handle);
  await provider.close(handle, callContext());
  await server.close();
  await real.close();
  const directory = join(FIXTURES, `zookeeper-${version}`);
  mkdirSync(directory, { recursive: true });
  const content: Captured = { state, answers };
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify(content, null, 2)}\n`);
}
