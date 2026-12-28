/**
 * Key material never leaves the gRPC client: every answer, and every event and frame body, passes through `withoutKeys`
 * before any other module reads it.
 *
 * The methods this package can call answer no key by themselves (`methods.ts`), but ChirpStack writes what a device and
 * its join server exchanged into event and frame bodies: an end-to-end encrypted device's application session key
 * stands in `joinServerContext`, and a relay's `UpdateUplinkListReq` carries `root_wor_s_key`. So a member is dropped,
 * with its value, at any depth, by one rule over its name alone: the last word of the name, in snake, kebab or camel
 * case, is one of `KEY_WORDS`, or the whole name is one of `KEY_NAMES`. The rule cannot tell a public key or a counter
 * someone called `door_key` from a secret, so it drops those too; `hotkey` and `turkey` are one word and stay.
 *
 * A device's `variables` are where a codec or an integration keeps its own secrets, and no name tells which of them is
 * one, so in a device's record all of them lose their values and keep their names (`withVariableNames`).
 */
import { MAX_VALUE_DEPTH } from "@libredb/provider-sdk/values";
import { ChirpstackFailure } from "./errors";

/** The last word of a name that carries a key; `mc_key_encrypted` is the one ChirpStack ends in another word. */
const KEY_WORDS = /(?:^| )(?:key|key encrypted|token|password|secret|authorization)$/;

/** Whole names, without case and separators: those that say key in no last word, and those often written as one word. */
const KEY_NAMES: ReadonlySet<string> = new Set([
  ...["kek", "keklabel", "sessionkeyid", "joinservercontext"],
  ...["appkey", "nwkkey", "genappkey", "appskey", "nwkskey", "nwksenckey", "snwksintkey", "fnwksintkey", "aeskey"],
  ...["mckey", "mckeyencrypted", "mcappskey", "mcnwkskey", "rootworskey", "worskey", "worsintkey", "worsenckey"],
  ...["apikey", "apitoken", "accesskey", "accesstoken", "authtoken", "privatekey", "secretkey", "sessionkey"],
]);

/**
 * The most arrays and objects an answer or a stream entry may be nested in, itself counted; ChirpStack's own bodies are
 * about ten levels deep. A cell the package answers must be one the host's value codec takes (`MAX_VALUE_DEPTH`), and
 * the codec may count from the whole batch, where a cell stands inside the batch, its rows and its row. An entry's body
 * stands inside the entry alone here, so two levels fewer are left.
 */
const DEEPEST = MAX_VALUE_DEPTH - 2;

function carriesKey(name: string): boolean {
  const words = name
    .replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .toLowerCase()
    .trim();
  return KEY_WORDS.test(words) || KEY_NAMES.has(words.replaceAll(" ", ""));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Buffer.isBuffer(value);
}

/** A value without its key members, and the names that were dropped from it, each once, sorted. */
export interface KeylessValue {
  readonly value: unknown;
  readonly dropped: readonly string[];
}

/** @throws {ChirpstackFailure} For a value nested past `DEEPEST` levels. */
export function withoutKeys(value: unknown): KeylessValue {
  const dropped = new Set<string>();
  const read = (node: unknown, depth: number): unknown => {
    const isList = Array.isArray(node);
    if (!isList && !isRecord(node)) return node;
    if (depth >= DEEPEST)
      throw new ChirpstackFailure(
        "query",
        `ChirpStack sent a value nested deeper than ${DEEPEST} levels, which this provider does not read.`,
      );
    if (isList) return node.map((item) => read(item, depth + 1));
    const kept: [string, unknown][] = [];
    for (const [name, member] of Object.entries(node)) {
      if (carriesKey(name)) dropped.add(name);
      else kept.push([name, read(member, depth + 1)]);
    }
    // fromEntries defines its members, so one named __proto__ stays a member.
    return Object.fromEntries(kept);
  };
  return { value: read(value, 0), dropped: [...dropped].sort() };
}

/** The answer that holds a device's record, its variables as their names alone. */
export function withVariableNames(answer: object): object {
  const { device } = answer as { readonly device?: { readonly variables?: object } | null };
  if (!device?.variables) return answer;
  return { ...answer, device: { ...device, variables: Object.keys(device.variables).sort() } };
}
