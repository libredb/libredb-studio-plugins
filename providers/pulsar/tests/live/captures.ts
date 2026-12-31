/**
 * The fixtures the tests replay: the package's own calls against a server that hands each request to the real one and
 * writes down what it answers, as the server wrote it, since a parse would change a number.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { answerOf, type Captured, type CapturedAnswer, everyCall, FIXTURES, keyOf } from "../helpers/captured";
import { fakePulsar, type Recorded } from "../helpers/pulsar-server";
import { callContext, openContext, served } from "../helpers/served";
import type { Standalone } from "./stack";

/** The headers of an answer that the package reads. A key of an encrypted message stands in another one. */
const KEPT = /^(?:content-type|x-pulsar-(?!base64-encryption|encryption|property-).*)$/;

/** The one setting of a broker that the package takes. The others hold what the server signs in with. */
const expiryOf = (body: Buffer): string => {
  const { subscriptionExpirationTimeMinutes } = JSON.parse(body.toString("utf8"));
  return JSON.stringify({ subscriptionExpirationTimeMinutes });
};

export async function capture({ version, port, tokens }: Standalone): Promise<void> {
  const answers: Record<string, CapturedAnswer> = {};
  /** Asks the real server, at its own address alone, for a path of the admin API. */
  async function ask({ method, path: asked, name }: Recorded): Promise<ReturnType<typeof answerOf>> {
    if (!/^\/admin\/v2\/[^\s]+$/.test(asked) || name.includes("/"))
      throw new Error("a request that is not in the table");
    const headers = { authorization: `Bearer ${tokens.admin}` };
    const answer = await fetch(`http://127.0.0.1:${port}${asked}`, { method, headers, redirect: "manual" });
    const body = Buffer.from(await answer.arrayBuffer());
    const text = name === "broker-settings" ? expiryOf(body) : body.toString("utf8");
    const kept = [...answer.headers].filter(([header]) => KEPT.test(header));
    const one: CapturedAnswer = {
      status: answer.status,
      headers: Object.fromEntries(kept),
      ...(name === "broker-settings" || Buffer.from(text).equals(body)
        ? { text }
        : { base64: body.toString("base64") }),
    };
    answers[keyOf({ method, path: asked })] = one;
    return answerOf(one);
  }
  const server = await fakePulsar({ every: ask });
  const provider = served();
  const { handle } = await provider.open(openContext(server.port, { connection: { password: tokens.admin } }));
  await everyCall(provider, handle);
  await provider.close(handle, callContext());
  await server.close();
  const directory = path.join(FIXTURES, `pulsar-${version}`);
  mkdirSync(directory, { recursive: true });
  // They come in another order each time, since some are asked for side by side.
  const sorted = Object.fromEntries(Object.entries(answers).toSorted(([a], [b]) => (a < b ? -1 : 1)));
  const text = JSON.stringify(sorted satisfies Captured, null, 2);
  if (Object.values(tokens).some((token) => text.includes(token))) throw new Error("a token is in the answers");
  writeFileSync(path.join(directory, "answers.json"), `${text}\n`);
}
