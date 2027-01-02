/**
 * What the package reads of a DQL text before it is sent. The text is never changed and never refused by what stands
 * here: Dgraph itself takes no writing text at the address it goes to, and a text that cannot be followed is its to
 * refuse. What is read decides the column that names a block, the order of the columns, and the two notices.
 *
 * It takes a time that grows with the text alone: every sign is read a bounded number of times.
 */

export interface Reading {
  /** The blocks that answer: neither those of variables nor fragments. A question for the whole schema has two. */
  readonly blocks: number;
  /** Whether it asks for fields by `expand`, whose order Dgraph changes from run to run. */
  readonly expands: boolean;
  /** Whether a list is put in order by a predicate without a `first`. */
  readonly opensOrder: boolean;
  /** Whether a block whose nodes `has` finds passes over some of them without a `first`. */
  readonly passesOver: boolean;
  /** The predicates it names, each once, without the sign of a reverse edge, a language and angle brackets. */
  readonly names: readonly string[];
  /** The names `count(uid)` answers under: `count`, or the alias in front of it. */
  readonly counts: readonly string[];
}

/** A string that never ends is read to the end, so that none of its signs is read again. */
const TOKEN =
  /\s+|#[^\n]*|"(?:[^"\\]|\\[^])*"?|<[^<>\s]*>|@[A-Za-z*.][A-Za-z0-9*.:-]*|\$\w+|\.\.\.|[A-Za-z_~\p{L}][\w.~/\p{L}-]*|-?\d[\w.]*|[^]/uy;
const REGEXP = /\/(?:[^/\\\n]|\\.)*\/[a-z]*/uy;
const NAME = /^[A-Za-z_~<\p{L}]/u;
const ORDER = /^order(?:asc|desc)$/;
const AS = /^as$/i;
const LOGIC = /^(?:and|or|not)$/i;

/** The directives that have brackets of their own. Brackets behind another one, or behind a language, are the field's. */
const DIRECTIVES: ReadonlySet<string> = new Set(["@filter", "@facets", "@cascade", "@groupby", "@recurse"]);
/** What holds no predicate between its brackets. */
const HOLDS_NONE: ReadonlySet<string> = new Set(["val", "uid", "len", "math", "expand", "type", "@facets", "@recurse"]);
/** Of these, what is a function in a filter alone: in front of brackets that stand between braces it is a field. */
const FIELDS: ReadonlySet<string> = new Set(["type", "len"]);
/** What holds a predicate and nothing else between its brackets, where another word before them is a field. */
const OF_ONE: ReadonlySet<string> = new Set(["count", "min", "max", "sum", "avg", "checkpwd"]);
const isFunction = (word: string | undefined): boolean =>
  word !== undefined && (OF_ONE.has(word) || HOLDS_NONE.has(word));
/** What holds a list of predicates. */
const HOLDS_MANY: ReadonlySet<string> = new Set(["@groupby", "@cascade"]);

interface Level {
  readonly opens: "{" | "(" | "[";
  /** The word in front of it. */
  readonly word: string | undefined;
  /** Whether nothing in it is a predicate. */
  readonly isSkipped: boolean;
  /** Whether it holds the arguments of a block or a field, such as `first: 10`. */
  readonly isArguments: boolean;
  commas: number;
  isOrdered: boolean;
  first: string | undefined;
  offset: string | undefined;
  /** Whether it is a block whose nodes `has` finds. */
  isOfHas: boolean;
}

/** The words and signs of `text`, without blanks and comments. */
function tokensOf(text: string): readonly string[] {
  const tokens: string[] = [];
  for (let at = 0; at < text.length;) {
    const before = tokens.at(-1);
    // Only an argument may be a regular expression: behind a value the sign divides.
    const isRegexp = text[at] === "/" && (before === "," || before === "(");
    const [token] = (isRegexp ? matchAt(REGEXP, text, at) : null) ?? matchAt(TOKEN, text, at) ?? [""];
    at += token.length;
    if (!/^[\s#]/u.test(token)) tokens.push(token);
  }
  return tokens;
}

function matchAt(expression: RegExp, text: string, at: number): RegExpExecArray | null {
  expression.lastIndex = at;
  return expression.exec(text);
}

const isName = (token: string | undefined): token is string => token !== undefined && NAME.test(token);
/** A name as an answer writes it. */
const withoutBrackets = (token: string): string => token.replace(/^<(.*)>$/, "$1");
const isDirective = (word: string | undefined): boolean => word !== undefined && DIRECTIVES.has(word);
const isAside = (token: string | undefined): boolean =>
  token?.startsWith("@") === true && !isDirective(token.toLowerCase());

/** Whether a bound is there and is not 0, which is as none: a number, a variable, or a count from the end. */
const isSet = (bound: string | undefined): boolean => bound !== undefined && !/^0+$/.test(bound);
const isBounded = ({ first }: Level): boolean => isSet(first);

class Reader {
  blocks = 0;
  expands = false;
  opensOrder = false;
  passesOver = false;
  readonly names = new Set<string>();
  readonly counts = new Set<string>();
  private readonly levels: Level[] = [];
  /** The open braces, counted as they come and go: to look through the levels for each word takes too long. */
  private braces = 0;
  private isInFragment = false;

  constructor(private readonly tokens: readonly string[]) {}

  read(): void {
    for (const [at, token] of this.tokens.entries()) {
      if (token === "{" || token === "(" || token === "[") this.open(token, at);
      else if (token === "}" || token === ")" || token === "]") this.close();
      else this.word(token, at);
    }
  }

  private open(opens: Level["opens"], at: number): void {
    const { tokens } = this;
    const above = this.levels.at(-1);
    if (opens === "{") {
      if (above === undefined) this.isInFragment = tokens[at - 2] === "fragment";
      this.braces += 1;
    }
    const before = opens === "(" ? tokens[isAside(tokens[at - 1]) ? at - 2 : at - 1] : undefined;
    // Dgraph reads the name of a function, and a directive of a block, in small and in capital letters.
    const called = before?.toLowerCase();
    const word = isFunction(called) || isDirective(called) ? called : before;
    const isOfBraces = opens === "(" && above?.opens === "{" && !isDirective(word);
    // The name of a block stands for nothing, also where it is the word of a function.
    const isBlock = isOfBraces && this.braces === 1 && !this.isInFragment;
    if (isBlock && word !== "var") this.blocks += 1;
    const holdsNone = word !== undefined && !isBlock && HOLDS_NONE.has(word) && !(isOfBraces && FIELDS.has(word));
    if (isOfBraces && !isBlock && word === "expand") this.expands = true;
    if (isOfBraces && !isBlock && word === "count") this.count(at);
    this.levels.push({
      opens,
      word,
      isSkipped: above?.isSkipped === true || (opens === "(" && above === undefined) || holdsNone,
      isArguments: isBlock || (isOfBraces && !holdsNone && !(word !== undefined && OF_ONE.has(word))),
      commas: 0,
      isOrdered: false,
      first: undefined,
      offset: undefined,
      isOfHas: false,
    });
  }

  /** Takes the name of the count whose bracket opens at `at`, where it counts the nodes and not the values of one. */
  private count(at: number): void {
    const { tokens } = this;
    if (withoutBrackets(tokens[at + 1] ?? "") !== "uid" || tokens[at + 2] !== ")") return;
    this.counts.add(tokens[at - 2] === ":" ? withoutBrackets(tokens[at - 3] ?? "") : "count");
  }

  private close(): void {
    const level = this.levels.pop();
    if (level?.opens === "{") this.braces -= 1;
    if (level === undefined || isBounded(level)) return;
    if (level.isOrdered) this.opensOrder = true;
    if (level.isOfHas && isSet(level.offset)) this.passesOver = true;
  }

  private word(token: string, at: number): void {
    const level = this.levels.at(-1);
    if (level === undefined || level.isSkipped) return;
    if (token === ",") {
      level.commas += 1;
      return;
    }
    const next = this.tokens[at + 1];
    if (level.isArguments) {
      if (next === ":") this.argument(level, token, this.tokens[at + 2]);
      return;
    }
    if (!isName(token) || next === ":" || AS.test(token) || AS.test(next ?? "") || this.tokens[at - 1] === "...")
      return;
    if (level.opens === "{") this.field(token, next);
    else if (level.opens === "(" && next !== "(") this.operand(level, token);
  }

  private argument(level: Level, name: string, value: string | undefined): void {
    if (name === "first") level.first = value;
    if (name === "offset") level.offset = value;
    if (name === "func") level.isOfHas = value?.toLowerCase() === "has";
    // A value that was computed is put in order too, and Dgraph gives all of those.
    if (!ORDER.test(name) || value === "val") return;
    level.isOrdered = true;
    if (isName(value)) this.take(value);
  }

  private field(token: string, next: string | undefined): void {
    const isBlockName = this.braces === 1 && !this.isInFragment;
    const called = token.toLowerCase();
    const isCall = next === "(" && isFunction(called) && !FIELDS.has(called);
    if (!isBlockName && !isCall) this.take(token);
  }

  /** A name between brackets: the first operand of a function is the predicate it looks at. */
  private operand({ word, commas }: Level, token: string): void {
    if (word === "@filter" || LOGIC.test(token)) return;
    if (commas === 0 || (word !== undefined && HOLDS_MANY.has(word))) this.take(token);
  }

  private take(token: string): void {
    const name = withoutBrackets(token.replace(/^~/, "")).replace(/^~/, "");
    if (name !== "uid" && name !== "_all_") this.names.add(name);
  }
}

export function readText(text: string): Reading {
  const tokens = tokensOf(text);
  // A question for the schema answers `schema`, and the whole one `types` too.
  if (tokens[0] === "schema") {
    const blocks = tokens[1] === "{" ? 2 : 1;
    return { blocks, expands: false, opensOrder: false, passesOver: false, names: [], counts: [] };
  }
  const reader = new Reader(tokens);
  reader.read();
  const { blocks, expands, opensOrder, passesOver, names, counts } = reader;
  return { blocks, expands, opensOrder, passesOver, names: [...names], counts: [...counts] };
}
