/**
 * What the server says of a request it refused, as the package's failure: the one place the server's own words enter a
 * sentence. They are classified as they came, and quoted only after `serverText` looked for the password in all of them.
 */
import { ENGINE_CODE_PATTERN } from "@libredb/provider-sdk/errors";
import type { Charset } from "./charset";
import type { ServerError } from "./codec";
import { configError, connectionError, CubridError, type ErrorFacts, NOT_A_BROKER } from "./errors";
import { serverText } from "./server-text";

/** The most of the server's words one sentence holds, and the most that are read. */
export const SERVER_TEXT_MAX_CHARACTERS = 4_000;
export const SERVER_TEXT_READ_BYTES = 64 * 1024;

export const CODE = Object.freeze({
  interrupted: -4,
  deadlock: -72,
  dbaOnly: -140,
  alterRefused: -158,
  noUser: -165,
  wrongPassword: -171,
  notShown: -424,
  syntax: -493,
  semantic: -494,
  notAuthorized: -581,
  noDatabase: -677,
  noProcess: -10_017,
  addressRefused: -10_018,
  otherTls: -10_103,
});

/** What the server refuses for want of a right, whatever its words are. */
const RIGHTS: ReadonlySet<number> = new Set([CODE.dbaOnly, CODE.alterRefused, CODE.notAuthorized]);

/** Every control character but the tab and the line feed. */
const CONTROLS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);

export const withoutControls = (text: string): string => text.replace(CONTROLS, "");

/** The server's words, ready to stand in a sentence or in an answer. */
export function quoted(words: string, forms: readonly string[]): string {
  // A part of a longer text could hold a part of the password that no form matches, so none of it is quoted.
  if (words.length > SERVER_TEXT_READ_BYTES) return "(the server's text was left out because it is longer than 64 KiB)";
  const safe = serverText(words, forms);
  if (safe !== words) return safe;
  const plain = withoutControls(words).trim();
  return plain.length > SERVER_TEXT_MAX_CHARACTERS ? `${plain.slice(0, SERVER_TEXT_MAX_CHARACTERS)}...` : plain;
}

/** What an error is read with. */
export interface FailureContext {
  /** Every form of the password, which no text of the server may hold. */
  readonly forms: readonly string[];
  readonly charset: Charset;
  /** Where in the statement the server's words place the fault, counted from 1. */
  readonly positionIn?: ((words: string) => number | undefined) | undefined;
}

const factsOf = (code: number): ErrorFacts =>
  ENGINE_CODE_PATTERN.test(String(code)) ? { engineCode: String(code) } : {};

/** What the server refused a request for, in its own words. */
function sentenceOf(code: number, words: string, forms: readonly string[]): string {
  return quoted(words, forms) || `CUBRID refused this with error ${code} and gave no reason.`;
}

/** The failure of a request on a connection that is signed in. */
export function serverFailure(error: ServerError, context: FailureContext): CubridError {
  const { code } = error;
  const words = context.charset.decode(error.words);
  const facts = factsOf(code);
  const sentence = sentenceOf(code, words, context.forms);
  if (code === CODE.interrupted) {
    return new CubridError("cancelled", "The statement was interrupted on the server.", facts);
  }
  const ofRights = code === CODE.syntax || code === CODE.semantic;
  if (RIGHTS.has(code) || (ofRights && words.includes("not authorized"))) {
    return new CubridError("permission", sentence, facts);
  }
  const position = context.positionIn?.(words);
  return new CubridError("query", sentence, { ...facts, ...(position === undefined ? {} : { position }) });
}

/** The failure of the greeting, which the broker answered with `code`. */
export function greetingFailure(code: number, withTls: boolean): CubridError {
  switch (code) {
    case CODE.otherTls:
      return connectionError(
        withTls
          ? "This broker does not use TLS. Choose SSL mode disable under SSL / TLS, or set SSL=ON for the broker."
          : "This broker takes only TLS connections. Choose an SSL mode under SSL / TLS.",
      );
    case CODE.addressRefused:
      return new CubridError("connection", "The broker's access list does not allow this address.", factsOf(code));
    case CODE.noProcess:
      return new CubridError(
        "connection",
        "The broker has no free process (MAX_NUM_APPL_SERVER). Try again later.",
        factsOf(code),
      );
    default:
      return connectionError(NOT_A_BROKER);
  }
}

/** The failure of the sign-in to `database`. */
export function signInFailure(error: ServerError, database: string, context: FailureContext): CubridError {
  const { code } = error;
  switch (code) {
    case CODE.noUser:
      return new CubridError("authentication", "This user does not exist in the database.", factsOf(code));
    case CODE.wrongPassword:
      return new CubridError("authentication", "The password is wrong or missing.", factsOf(code));
    case CODE.noDatabase:
      // The server's own words name its host.
      return configError(
        `Database ${database} does not exist on this server, or it is not started. Letter case matters.`,
      );
    case CODE.addressRefused:
    case CODE.noProcess:
      return greetingFailure(code, false);
    default: {
      const sentence = sentenceOf(code, context.charset.decode(error.words), context.forms);
      return new CubridError("connection", `The server opened no connection: ${sentence}`, factsOf(code));
    }
  }
}
