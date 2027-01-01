/**
 * The editor's text as one command. The reader answers a command or a refusal for every text there is, and where it
 * refuses, no request is sent.
 *
 * A filter is full of quotes of its own, so it is not read as words: `where` takes all that is left.
 */
import { BOUNDS, counted } from "./bounds";
import { refusalOfFilter } from "./filter";
import type { CommandName, Product } from "./product";
import { shownSentence } from "./shown";

/** A look at the first messages of a queue. */
export interface Browse {
  readonly name: "browse";
  readonly queue: string;
  readonly limit: number;
  readonly filter: string | undefined;
}

export type Command =
  | Browse
  | { readonly name: "message"; readonly queue: string; readonly id: string }
  | { readonly name: "consumers"; readonly queue: string | undefined }
  | { readonly name: "queues" | "addresses" | "topics" | "subscriptions" | "connections" };

export interface Refused {
  readonly refusal: string;
}

/** The words of other tools for what this connection does not do. */
const CHANGES: ReadonlySet<string> = new Set([
  "purge",
  "delete",
  "remove",
  "send",
  "move",
  "copy",
  "retry",
  "pause",
  "resume",
  "consume",
  "receive",
]);

const NOTHING = "There is no command to run.";
const TOO_LONG = `A command takes at most ${counted(BOUNDS.commandBytes)} bytes.`;
const SINGLE_QUOTE = "Write a name with a blank in double quotes.";
const BAD_QUOTES =
  'A name in double quotes is written as in JSON, such as "a name", with a blank or nothing behind it.';
const ONE_AT_A_TIME = "One command at a time.";
const NAME_FORM = `A name takes 1 to ${counted(BOUNDS.name)} characters, no NUL and no half of a character.`;
const ID_FORM = `An id takes 1 to ${counted(BOUNDS.id)} characters and no control character.`;
const OPTIONS = "Behind browse <queue> come limit <number> and where <filter>, each once and in this order.";
const MAX_SHOWN = 40;

const isFailure = (value: unknown): value is Refused =>
  typeof value === "object" && value !== null && "refusal" in value;
const refused = (refusal: string): Refused => ({ refusal });

interface Word {
  readonly text: string;
  readonly quoted: boolean;
  /** Whether it stands on a later line than the word before it. */
  readonly nextLine: boolean;
}

/** Reads words from the front of a text and leaves the rest. */
class Words {
  constructor(private rest: string) {}

  /** The next word, undefined at the end, or why it is none. */
  next(): Word | Refused | undefined {
    const blank = /^\s*/.exec(this.rest)?.[0] ?? "";
    const text = this.rest.slice(blank.length);
    if (text === "") return undefined;
    const nextLine = /[\n\r]/.test(blank);
    if (text.startsWith("'")) return refused(SINGLE_QUOTE);
    if (!text.startsWith('"')) {
      const word = /^\S+/.exec(text)?.[0] ?? "";
      this.rest = text.slice(word.length);
      return { text: word, quoted: false, nextLine };
    }
    const end = /^"(?:[^"\\]|\\.)*"(?=\s|$)/.exec(text)?.[0];
    if (end === undefined) return refused(BAD_QUOTES);
    this.rest = text.slice(end.length);
    try {
      return { text: JSON.parse(end) as string, quoted: true, nextLine };
    } catch {
      return refused(BAD_QUOTES);
    }
  }

  /** All that is left, without the blanks around it. */
  take(): string {
    const left = this.rest.trim();
    this.rest = "";
    return left;
  }
}

/** Why there may be nothing behind the last word, or undefined where there is nothing. */
function endOf(words: Words, form: string): Refused | undefined {
  const word = words.next();
  if (word === undefined) return undefined;
  return !isFailure(word) && word.nextLine ? refused(ONE_AT_A_TIME) : refused(form);
}

const isName = (name: string): boolean =>
  name !== "" && name.length <= BOUNDS.name && !name.includes("\0") && name.isWellFormed();

/** The name behind a command, or undefined where none stands there. */
function nameOf(words: Words): string | Refused | undefined {
  const word = words.next();
  if (word === undefined || isFailure(word)) return word;
  if (word.nextLine) return refused(ONE_AT_A_TIME);
  return isName(word.text) ? word.text : refused(NAME_FORM);
}

function readBrowse(words: Words, product: Product): Command | Refused {
  const queue = nameOf(words);
  if (queue === undefined) return refused("browse takes the name of a queue, as in browse orders limit 20.");
  if (isFailure(queue)) return queue;
  let limit: number | undefined;
  for (let word = words.next(); word !== undefined; word = words.next()) {
    if (isFailure(word)) return word;
    if (!word.quoted && word.text === "where") {
      const filter = words.take();
      const refusal = refusalOfFilter(filter);
      return refusal === undefined
        ? { name: "browse", queue, limit: limit ?? BOUNDS.messages, filter }
        : refused(refusal);
    }
    if (word.quoted || word.text !== "limit" || limit !== undefined) {
      return refused(word.nextLine ? ONE_AT_A_TIME : OPTIONS);
    }
    const count = words.next();
    if (count === undefined || isFailure(count) || !/^[1-9][0-9]{0,4}$/.test(count.text)) {
      return refused(product.limitForm);
    }
    limit = Number(count.text);
    if (limit > product.mostMessages) return refused(product.limitForm);
  }
  return { name: "browse", queue, limit: limit ?? BOUNDS.messages, filter: undefined };
}

function readMessage(words: Words): Command | Refused {
  const form = "message takes the name of a queue and the id of a message, as the column id shows it.";
  const queue = nameOf(words);
  if (isFailure(queue)) return queue;
  const id = queue === undefined ? undefined : words.next();
  if (queue === undefined || id === undefined) return refused(form);
  if (isFailure(id)) return id;
  if (id.nextLine) return refused(ONE_AT_A_TIME);
  if (id.text === "" || id.text.length > BOUNDS.id || /\p{Cc}/u.test(id.text) || !id.text.isWellFormed()) {
    return refused(ID_FORM);
  }
  return endOf(words, form) ?? { name: "message", queue, id: id.text };
}

function readConsumers(words: Words): Command | Refused {
  const queue = nameOf(words);
  if (isFailure(queue)) return queue;
  return endOf(words, "consumers takes the name of one queue, or nothing for all.") ?? { name: "consumers", queue };
}

/** `a, b and c`. */
const listed = (names: readonly string[]): string => `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function unknownWord(word: string, { commands, instead }: Product): Refused {
  if (CHANGES.has(word.toLowerCase())) return refused(`This connection only looks: ${word} is not offered.`);
  const other = Object.hasOwn(instead, word) ? instead[word as CommandName] : undefined;
  if (other !== undefined) return refused(other);
  const shown = word.length > MAX_SHOWN ? `${word.slice(0, MAX_SHOWN).toWellFormed()}...` : word;
  return refused(shownSentence(`${shown} is no command here. It takes ${listed(commands)}.`));
}

/** The text without a byte order mark and without the blank lines and the comments at its top. */
const withoutTop = (text: string): string =>
  text.replace(/^\uFEFF/, "").replace(/^(?:[^\S\n]*(?:#[^\n]*)?(?:\n|$))+/, "");

/** The command of the editor's text, or why there is none. */
export function readCommand(text: string, product: Product): Command | Refused {
  if (Buffer.byteLength(text, "utf8") > BOUNDS.commandBytes) return refused(TOO_LONG);
  const words = new Words(withoutTop(text));
  const first = words.next();
  if (first === undefined) return refused(NOTHING);
  if (isFailure(first)) return first;
  const name = product.commands.find((each) => !first.quoted && each === first.text);
  switch (name) {
    case undefined:
      return unknownWord(first.text, product);
    case "browse":
      return readBrowse(words, product);
    case "message":
      return readMessage(words);
    case "consumers":
      return readConsumers(words);
    default:
      return endOf(words, `${name} takes nothing behind it.`) ?? { name };
  }
}
