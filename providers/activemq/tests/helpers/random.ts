/** Random texts from a fixed seed, so a run that fails fails again. */

/** Numbers from 0 to below `most`, the same ones for the same seed. */
function randomFrom(seed: number): (most: number) => number {
  let state = seed;
  return (most) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * most);
  };
}

/** What a name or a command could be made of to become another one. */
const PIECES = [
  ...[
    ",",
    "=",
    ":",
    "*",
    "?",
    '"',
    "'",
    "\\",
    '\\"',
    "\n",
    "\r",
    "\t",
    " ",
    "&",
    ";",
    "#",
    "{",
    "}",
    "[",
    "]",
    "/",
    "$",
    "%",
  ],
  ...["a", "Queue", "orders", "\u0130", "\ud83d\ude00", "&amp;", "{broker}", "{queue}", "$&", "$1", "\u00a0", "\u2028"],
  ...[",type=Broker", ',queue="x', "},{", '"}]', ",*", "subcomponent=queues", "java.lang.String"],
];

export function randomNames(count: number, seed = 1): string[] {
  const random = randomFrom(seed);
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + random(8) }, () => PIECES[random(PIECES.length)]).join(""),
  );
}

/** Words of both products' commands, with words of operations that exist and that no request names. */
const WORDS = [
  ...["browse", "message", "queues", "addresses", "topics", "subscriptions", "consumers", "connections"],
  ...["limit", "where", "limit 5", "limit 400", "where n = 1", "where region = 'eu'", "ID:x-1-1:1:1:1:1"],
  ...["purge()", "removeMessages", "pause", "sendTextMessage", "getMessage", "browseMessages()", "orders", '"a b"'],
  ...["XPATH '1'", "AND", "OR", "(", ")", "''", "--", "/*", "*/", "\r\n", "# x"],
];

/** Lines of the editor, the most of which begin as a command does. */
export function randomLines(count: number, seed = 2): string[] {
  const random = randomFrom(seed);
  const pick = (from: readonly string[]) => from[random(from.length)] as string;
  return Array.from({ length: count }, () => {
    const first = random(4) === 0 ? pick(PIECES) : (WORDS[random(8)] as string);
    const rest = Array.from({ length: random(6) }, () => pick(random(2) === 0 ? WORDS : PIECES));
    return [first, ...rest].join(random(5) === 0 ? "" : " ");
  });
}
