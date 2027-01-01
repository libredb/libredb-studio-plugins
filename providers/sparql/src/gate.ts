/**
 * The gate every text passes before it is sent, the package's own among them. A server can run what arrives as a query
 * in more ways than the four forms that read, so a text is read here by its tokens (lexer.ts): the declarations in
 * front, then one form, then words of a closed list alone. What is not known is refused.
 *
 * On a read-only connection it refuses two things more: `SERVICE`, with which the server calls another host, and a
 * function by an address outside of the standards, which somebody may have added to the server and which does what its
 * writer chose.
 */
import { refusedBeforeSend } from "./errors";
import { type Token, TIGHT_LESS, tokensOf } from "./lexer";
import { shownToken } from "./shown";

const FORMS = ["SELECT", "ASK", "CONSTRUCT", "DESCRIBE"] as const;
export type Form = (typeof FORMS)[number];

/** A text the gate passed. No other module makes one, and the client sends nothing else. */
class PassedQuery {
  private readonly passed = true;
  constructor(
    readonly text: string,
    readonly form: Form,
    /** Whether it groups its rows and gives its answer no order, so that a server may give them in another each time. */
    readonly hasLooseGroups: boolean,
  ) {
    Object.freeze(this);
  }
}
export type Query = PassedQuery;

const wordList = (...lines: readonly string[]): ReadonlySet<string> => new Set(lines.join(" ").split(" "));

/** The words of a query behind its declarations. One of a later version of SPARQL is refused until it stands here. */
const WORDS = wordList(
  "SELECT DISTINCT REDUCED AS CONSTRUCT DESCRIBE ASK WHERE FROM NAMED GROUP BY HAVING ORDER ASC DESC LIMIT OFFSET",
  "VALUES UNDEF GRAPH OPTIONAL UNION MINUS FILTER BIND SERVICE SILENT EXISTS NOT IN LATERAL UNFOLD SEPARATOR TRUE FALSE",
  "COUNT SUM MIN MAX AVG SAMPLE GROUP_CONCAT STR LANG LANGMATCHES LANGDIR HASLANG HASLANGDIR DATATYPE BOUND IRI URI",
  "BNODE RAND ABS CEIL FLOOR ROUND CONCAT STRLEN UCASE LCASE ENCODE_FOR_URI CONTAINS STRSTARTS STRENDS STRBEFORE",
  "STRAFTER YEAR MONTH DAY HOURS MINUTES SECONDS TIMEZONE TZ NOW UUID STRUUID MD5 SHA1 SHA256 SHA384 SHA512 COALESCE IF",
  "STRLANG STRLANGDIR STRDT SAMETERM ISIRI ISURI ISBLANK ISLITERAL ISNUMERIC REGEX SUBSTR REPLACE TRIPLE SUBJECT",
  "PREDICATE OBJECT ISTRIPLE ADJUST",
);
const UPDATES = wordList("INSERT DELETE LOAD CLEAR DROP CREATE ADD MOVE COPY WITH");
const DECLARATIONS = wordList("BASE PREFIX VERSION");

/** The pragmas that choose graphs and inference, and have the server fetch nothing. */
const DEFINES = wordList("input:default-graph-uri input:named-graph-uri input:inference input:same-as");
/** The built-in functions of Virtuoso that are called, all of which answer from their arguments alone. */
const BUILT_IN = [
  ...["contains", "st_intersects", "st_within", "st_contains", "st_distance", "st_point", "st_geomfromtext", "st_x"],
  ...["st_y", "dateadd", "datediff", "datestring", "upper", "lower"],
];
const BUILT_IN_SET: ReadonlySet<string> = new Set(BUILT_IN);

/** What the addresses of the functions begin with that a read-only connection calls. */
const STANDARD = [
  "http://www.w3.org/2001/XMLSchema#",
  "http://www.w3.org/2005/xpath-functions",
  "http://www.opengis.net/def/function/geosparql/",
  "http://jena.apache.org/ARQ/function#",
  "http://jena.apache.org/ARQ/function/aggregate#",
  "http://jena.apache.org/ARQ/property#",
  "http://jena.apache.org/function/spatial#",
  "http://jena.apache.org/spatial#",
  "http://jena.apache.org/text#",
];

const MAX_TEXT_MIB = 1;
const NOTHING = "There is no query to run.";
const TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes.`;
const HALF_CHARACTER = "The text holds half of a character, which cannot be sent as it is.";
const NO_FORM = "A query starts with SELECT, ASK, CONSTRUCT or DESCRIBE, behind its BASE and PREFIX lines.";
const BASE_TAKES = "BASE takes a whole http, https or urn address.";
const DEFINE_TAKES =
  "DEFINE takes input:default-graph-uri, input:named-graph-uri, input:inference and input:same-as here.";
const NO_SCHEME = "Write the whole address with its scheme.";
const NO_SERVICE = "A read-only connection does not send SERVICE, with which the server calls another host.";

const OPENLINK = "openlinksw";
const BUILT_IN_ADDRESS = `${OPENLINK}.com/schemas/bif`;

/**
 * A cast such as LONG::, SQLVAL:: or SPECIAL:: that one server reads in front of an address, then calls the code behind
 * it. Stripped before an address is judged, so the code behind the cast is refused and a relative name behind it needs a
 * scheme like any other.
 */
const CAST = /^(?:[A-Za-z][A-Za-z0-9_]*::)+/;
/** Whether an address carries a scheme, once any cast in front of it is gone. */
const hasScheme = (address: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(address.replace(CAST, ""));

/** The name of a built-in function `address` stands for, empty for the beginning of their addresses alone. */
function builtInOf(address: string): string | undefined {
  if (address.startsWith("bif:")) return address.slice("bif:".length);
  const at = address.indexOf(BUILT_IN_ADDRESS);
  // One sign, `#` in most texts, stands between the two.
  return at === -1 ? undefined : address.slice(at + BUILT_IN_ADDRESS.length + 1);
}

/** Refuses an address that names code of the server, written as `token`. */
function refuseCode(address: string, token: string): void {
  const lower = address.toLowerCase().replace(CAST, "");
  if (lower.startsWith("sql:") || lower.startsWith("java:") || lower.includes(`${OPENLINK}.com/schemas/sql`)) {
    throw refusedBeforeSend(`${shownToken(token)} is code of the server, which this provider does not call.`);
  }
  const builtIn = builtInOf(lower);
  if (builtIn === undefined || builtIn === "" || BUILT_IN_SET.has(builtIn)) return;
  throw refusedBeforeSend(
    `${shownToken(token)} is not among the built-in functions this provider calls: ${BUILT_IN.join(", ")}.`,
  );
}

const upper = (token: Token | undefined): string | undefined =>
  token?.kind === "word" ? token.text.toUpperCase() : undefined;

/** The reading of one text. */
class Reading {
  private readonly prefixes = new Map<string, string>();
  /** The places of the addresses that BASE and PREFIX declare. */
  private readonly declared = new Set<number>();
  /** Whether a BASE stands in front, which turns a relative address into one with a scheme. */
  private hasBase = false;
  private at = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  /** Passes the declarations, and answers the form behind them. */
  form(): Form {
    if (this.tokens.length === 0) throw refusedBeforeSend(NOTHING);
    while (this.declares());
    const word = upper(this.tokens[this.at]);
    const form = FORMS.find((each) => each === word);
    if (form !== undefined) return form;
    if (word === undefined || !UPDATES.has(word)) throw refusedBeforeSend(NO_FORM);
    throw refusedBeforeSend(
      `This provider reads only, so ${word} is not sent. Write SELECT, ASK, CONSTRUCT or DESCRIBE.`,
    );
  }

  /** Passes one declaration, and answers whether one stood there. */
  private declares(): boolean {
    const { tokens, at } = this;
    const [first, second] = [tokens[at + 1], tokens[at + 2]];
    switch (upper(tokens[at])) {
      case "BASE":
        if (first?.kind !== "iri") return false;
        if (!/^(?:https?:\/\/|urn:)/i.test(first.value)) throw refusedBeforeSend(BASE_TAKES);
        // A short name under it would be code of the server.
        if (first.value.toLowerCase().includes(OPENLINK)) refuseCode("sql:", first.text);
        this.hasBase = true;
        this.declared.add(at + 1);
        this.at += 2;
        return true;
      case "PREFIX":
        if (first?.kind !== "name" || first.local !== "" || second?.kind !== "iri") return false;
        this.prefixes.set(first.value, second.value);
        this.declared.add(at + 2);
        this.at += 3;
        return true;
      case "VERSION":
        if (first?.kind !== "string") return false;
        this.at += 2;
        return true;
      case "DEFINE": {
        const takes = second?.kind === "string" || second?.kind === "iri" || second?.kind === "name";
        if (first === undefined || !DEFINES.has(first.text.toLowerCase()) || !takes) {
          throw refusedBeforeSend(DEFINE_TAKES);
        }
        this.at += 3;
        return true;
      }
      default:
        return false;
    }
  }

  hasLooseGroups(): boolean {
    let depth = 0;
    let isGrouped = false;
    for (const token of this.tokens) {
      if (token.text === "{") depth += 1;
      else if (token.text === "}") depth -= 1;
      const word = upper(token);
      if (word === "GROUP") isGrouped = true;
      else if (word === "ORDER" && depth === 0) return false;
    }
    return isGrouped;
  }

  /** Judges every token behind the declarations by its word, and every name and address of the text. */
  judge(readOnly: boolean): void {
    for (const [place, token] of this.tokens.entries()) {
      if (token.kind === "word" && place >= this.at) this.judgeWord(token, readOnly);
      if (token.kind !== "iri" && token.kind !== "name") continue;
      const address = token.kind === "iri" ? this.judgeAddress(token, place) : this.judgeName(token);
      refuseCode(address, token.text);
      if (this.tokens[place + 1]?.text !== "(") continue;
      // A relative address in call position is a stored procedure of the server to one reader, so it needs a scheme. A
      // BASE in front gives a plain relative address one, but not one behind a cast, which that reader leaves relative.
      if (!hasScheme(address) && (CAST.test(address) || !this.hasBase)) throw refusedBeforeSend(NO_SCHEME);
      if (!readOnly) continue;
      if (STANDARD.some((each) => address.startsWith(each)) || address.toLowerCase().startsWith("bif:")) continue;
      throw refusedBeforeSend(
        `A read-only connection calls only the functions of SPARQL, XPath, GeoSPARQL and Jena, and takes no list behind a property: ${shownToken(token.text)}.`,
      );
    }
  }

  private judgeWord(token: Token, readOnly: boolean): void {
    if (token.text === "a") return;
    const word = token.text.toUpperCase();
    if (DECLARATIONS.has(word)) throw refusedBeforeSend(`${word} stands only at the start of a query.`);
    if (!WORDS.has(word)) {
      throw refusedBeforeSend(`${shownToken(word)} is no word of a SPARQL query this provider knows.`);
    }
    if (readOnly && word === "SERVICE") throw refusedBeforeSend(NO_SERVICE);
  }

  private judgeAddress({ value }: Token, place: number): string {
    // One reader takes `?a<='b>'` and `?a<ex:b#>` for comparisons and another for addresses, so what stands behind the
    // quote or the hash differs. An address with a scheme that is no prefix of this text is one to each of them.
    if (/['#]/.test(value) && !this.declared.has(place)) {
      const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value)?.[1];
      if (scheme === undefined || this.prefixes.has(scheme)) throw refusedBeforeSend(TIGHT_LESS);
    }
    if (value.startsWith("//")) throw refusedBeforeSend(NO_SCHEME);
    return value;
  }

  /** The address a name stands for. A prefix that the text does not declare may be one the server knows by itself. */
  private judgeName({ value: prefix, local, text }: Token): string {
    if (/^service/i.test(prefix)) {
      throw refusedBeforeSend(
        `Choose another prefix than ${shownToken(`${prefix}:`)}, which reads like the word SERVICE.`,
      );
    }
    const written = `${prefix}:${local}`;
    const declared = this.prefixes.get(prefix);
    if (declared === undefined) return written;
    refuseCode(written, text);
    return `${declared}${local}`;
  }
}

/** `text` once it passed the gate of a connection that is `readOnly` or is not, and the refusal of any other. */
export function readQuery(text: string, readOnly: boolean): Query {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TOO_LARGE);
  if (!text.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  const reading = new Reading(tokensOf(text));
  const form = reading.form();
  reading.judge(readOnly);
  return new PassedQuery(text, form, reading.hasLooseGroups());
}
