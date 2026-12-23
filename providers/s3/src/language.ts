/**
 * The agent request reader of the s3api language's data (the s3 engine's `statementLanguageData` in the manifest), at
 * its slot of the function table (`functions.ts`). Studio calls it on its server, synchronously, with the text alone,
 * and it knows no connection. The confirmation reader is `confirmation.ts`, apart from it, since it reads the console's
 * writes, which no module of the agent's reaches.
 *
 * It (`/statementLanguageData/agent/request/reader`) is the record's own agent reader
 * (`readS3AgentStatement`) with no pinned bucket, as the legacy admission read it, for every request the form admits
 * (no longer than 4,096 code units, not blank); the record reads the same text again with the connection's pinned
 * bucket before it sends anything. A refused command answers the agent reader's code as it is, one code per sentence
 * (`S3AgentRefusalCode`), each a refusal the language data declares with one fixed sentence (`readerRefusals.answered`
 * in the manifest): the agent reader's own sentence, but for `request`, where the agent reader forwards the console
 * parser's sentence and the data names the rule instead, since a forwarded sentence can name what the command typed.
 * An admitted command answers its identity, the JSON of the plan the agent's client sends, so a read written with or
 * without aws, with `--bucket=sales` or `--bucket sales`, is one read and two keys are two. Studio's repair fingerprint
 * is the SHA-256 of `s3api:` and that identity, byte for byte the legacy fingerprint's text. A command is at most 4,096
 * code units, so its plan's JSON is far inside the SDK's identity bound. A throw stays a throw: it is a defect, which
 * Studio answers with the declared `failed` refusal and logs.
 */
import type { RequestReading } from "@libredb/provider-sdk/calls";
import { readS3AgentStatement } from "./agent-statement";

/** One agent command read to its identity, or to the code of the rule that refuses it. */
export function readS3apiAgentRequest(text: string): RequestReading {
  const reading = readS3AgentStatement(text);
  return reading.ok
    ? { admitted: true, identity: JSON.stringify(reading.plan) }
    : { admitted: false, refusal: reading.code };
}
