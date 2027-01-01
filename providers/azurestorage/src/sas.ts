/**
 * A shared access signature as the connection sends it: the parameters a SAS has and no other, each decoded once and
 * encoded again, so a signature is sent in one spelling whichever it was pasted in. What a SAS says of itself is read
 * for the sentences about it alone; what it allows is for the service to decide.
 */
import { refusedField } from "./errors";
import { encoded, isSameResource, type Resource } from "./requests";

/**
 * The names Microsoft's documentation gives for an account SAS, a service SAS and a user delegation SAS, without those
 * that set a header of the answer (`rscc` and its like) or that need a token beside the SAS.
 */
export const SAS_PARAMETERS: ReadonlySet<string> = new Set(
  "sv ss srt sp st se spr sip sig ses sr si tn spk srk epk erk sdd skoid sktid skt ske sks skv saoid suoid scid".split(
    " ",
  ),
);

export interface Sas {
  /** The parameters as they stand behind the query of a request. */
  readonly query: string;
  /** What makes it a secret, without its escapes. */
  readonly signature: string;
  /** What it allows, letter by letter; undefined where a stored policy says it. */
  readonly permissions: string | undefined;
  /** When it begins and ends, in milliseconds, where it says so in a form that is read. */
  readonly starts: number | undefined;
  readonly ends: number | undefined;
  /** Whether it reaches a range of keys of its table alone. */
  readonly ofKeyRange: boolean;
}

const NO_SIGNATURE = "This is no SAS token: it holds no sig.";
const HALF_ESCAPE = "The SAS is not written as one: it holds a % that begins no escape.";
const NEEDS_RESOURCE =
  "This SAS is for one container, table or queue. Name it under Only this resource, such as containers/reports.";
const TOO_NARROW = "This SAS reaches one blob or directory. Use one for a container, or for the account.";

const unknownParameter = (named: string) =>
  refusedField(`The SAS holds ${named} which this connection does not send. Make one without it.`);

/** Whether `text` is a SAS, for a field that takes another secret. */
export const looksLikeSas = (text: string): boolean => /^\?|^sv=|&sig=/.test(text);

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw refusedField(HALF_ESCAPE);
  }
}

/** The parameters by name, each there once. */
function parametersOf(text: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const pair of text.split("&")) {
    const at = pair.indexOf("=");
    const name = pair.slice(0, Math.max(at, 0));
    if (!SAS_PARAMETERS.has(name)) {
      throw unknownParameter(/^[A-Za-z]{1,32}$/.test(name) ? `the parameter ${name},` : "a parameter");
    }
    if (found.has(name)) throw unknownParameter(`the parameter ${name} twice,`);
    found.set(name, decoded(pair.slice(at + 1)));
  }
  return found;
}

function timeOf(text: string | undefined): number | undefined {
  const time = text === undefined || !/^\d{4}-\d{2}-\d{2}/.test(text) ? Number.NaN : Date.parse(text);
  return Number.isNaN(time) ? undefined : time;
}

/** Reads the SAS in `text` for a connection to the whole account, or to `only`. */
export function readSas(text: string, only: Resource | undefined): Sas {
  const written = text.replace(/^\?/, "");
  if (!/(?:^|&)sig=[^&]/.test(written)) throw refusedField(NO_SIGNATURE);
  const parameters = parametersOf(written);
  const resource = parameters.get("sr");
  const table = parameters.get("tn");
  if (!parameters.has("ss") && only === undefined) throw refusedField(NEEDS_RESOURCE);
  if (resource !== undefined && resource !== "c") throw refusedField(TOO_NARROW);
  if (table !== undefined && only !== undefined && !isSameResource(only, { kind: "table", name: table })) {
    throw refusedField(/^[A-Za-z0-9]{3,63}$/.test(table) ? `This SAS is for the table ${table}.` : NEEDS_RESOURCE);
  }
  const query = [...parameters].map(([name, value]) => `${name}=${encoded(value)}`).join("&");
  return {
    query,
    signature: parameters.get("sig") as string,
    permissions: parameters.get("sp"),
    starts: timeOf(parameters.get("st")),
    ends: timeOf(parameters.get("se")),
    ofKeyRange: ["spk", "srk", "epk", "erk"].some((name) => parameters.has(name)),
  };
}
