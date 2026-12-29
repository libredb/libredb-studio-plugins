/**
 * What a text of the editor may do that Studio asks for before it runs, at its slot of the function table
 * (generators.ts). It reads a text as the run does, and on a read-only connection answers the gate's own refusal.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { SurrealdbError } from "./errors";
import { refuseWrite, Tokens } from "./gate";
import { type Lexed, lex } from "./lex";
import { DEFINED_PATHS, EFFECT_FUNCTIONS, EFFECT_METHODS, READ_FUNCTIONS } from "./read-functions";
import { placeText } from "./use";

/** The words that change or end something that is there. CREATE, INSERT and RELATE only add. */
const ASKED = new Set(["ACCESS", "ALTER", "DELETE", "KILL", "OPTION", "REBUILD", "REMOVE", "UPDATE", "UPSERT"]);
/** The words behind which FUNCTION names the kind of a definition and is no function in JavaScript. */
const DEFINING = new Set(["DEFINE", "ALTER", "REMOVE"]);

/** Whether the path that begins at `at` is the name a DEFINE FUNCTION gives, or that one of its kin takes. */
function isDefinition(tokens: Tokens, at: number): boolean {
  let before = at - 1;
  while (["OVERWRITE", "IF", "NOT", "EXISTS"].includes(tokens.word(before) ?? "")) before -= 1;
  return tokens.word(before) === "FUNCTION" && DEFINING.has(tokens.word(before - 1) ?? "");
}

function callsEffect(tokens: Tokens, at: number): boolean {
  const word = tokens.word(at) as string;
  if (word === "FUNCTION") return !tokens.isMember(at) && !tokens.isKey(at) && !DEFINING.has(tokens.word(at - 1) ?? "");
  const end = tokens.behindPath(at);
  if (!tokens.isOp(end, "(")) return false;
  const path = tokens.path(at, end);
  if (tokens.isMember(at)) return EFFECT_METHODS.has(path);
  if (end === at + 1) return EFFECT_FUNCTIONS.has(path);
  if (READ_FUNCTIONS.has(path)) return false;
  return !(DEFINED_PATHS.has(path.split("::", 1)[0] as string) && isDefinition(tokens, at));
}

/** The operations of a text, each once, in upper case; none for one that only reads or adds. */
function operationsOf(text: string, { tokens: list, unclear }: Lexed): string[] {
  const tokens = new Tokens(text, list);
  const found = new Set<string>();
  let defines = false;
  for (let at = 0; at < list.length; at += 1) {
    if (tokens.isOp(at, ";")) defines = false;
    const inside = tokens.recordText(at);
    if (inside !== undefined) for (const each of operationsOf(inside, lex(inside))) found.add(each);
    if (tokens.kind(at) === "quoted" && (tokens.isOp(at + 1, "::") || tokens.isOp(at - 1, "::"))) found.add("UNREAD");
    if (tokens.kind(at) !== "word" || tokens.isOp(at - 1, "::")) continue;
    if (callsEffect(tokens, at)) found.add("FUNCTION");
    if (tokens.isMember(at) || tokens.isKey(at)) continue;
    const word = tokens.word(at) as string;
    if (word === "DEFINE") defines = true;
    else if (word === "OVERWRITE" && defines) found.add("DEFINE");
    else if (ASKED.has(word)) found.add(word);
  }
  if (unclear !== undefined || tokens.parsedParam() !== undefined) found.add("UNREAD");
  return [...found];
}

/** The failure's own sentence, where `run` refuses the text. */
function refusedSentence(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof SurrealdbError) return error.message;
    throw error;
  }
}

export function surrealqlConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const lexed = lex(text);
  if (connection?.readOnly === true) {
    const sentence = refusedSentence(() => {
      const placed = placeText(text, lexed, { from: {}, heldTo: {}, token: false });
      refuseWrite(placed.text, placed.lexed);
    });
    if (sentence !== undefined) return { kind: "refusal", sentence };
  }
  return { kind: "operations", operations: operationsOf(text, lexed) };
}
