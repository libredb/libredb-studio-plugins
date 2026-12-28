/**
 * gNMI paths in the package's two spellings.
 *
 * In a read request a path is written in gNMI's own string form, `/interfaces/interface[name=Ethernet1/0]/state`, with
 * `\` before a `]` or a `\` of a key value. In the Keys panel, whose separator is `/`, the same form is used without
 * the leading `/` and with the characters that would end a segment or a key percent-encoded,
 * `openconfig-interfaces:interfaces/interface[name=Ethernet1%2F0]/state`, so a key splits at `/` alone.
 *
 * List keys carry their names because gNMI addresses an entry by them and no gNMI call answers a list's key statement.
 * On the wire a path is `PathElem` messages and never a string.
 *
 * A name keeps its module prefix where the module changes and loses it where it repeats the parent's: a name without a
 * prefix belongs to its parent's module (RFC 7951, section 4), so nothing is lost and a target that insists on the
 * prefix of an augmenting module still gets it.
 */
import { RequestRefusal } from "./errors";

export interface PathElement {
  readonly name: string;
  readonly key: Readonly<Record<string, string>>;
}

export type Path = readonly PathElement[];

/** Characters a reader cannot see, or that turn the text around them: controls, format marks and line separators. */
const UNSEEN = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** `text` with every unseen character written as its code point, for a sentence or a name. */
export function visible(text: string): string {
  return text.replace(UNSEEN, (character) => `\\u{${(character.codePointAt(0) as number).toString(16)}}`);
}

/**
 * UTF-8 byte order, which is the order of code points and not the default sort's: that one compares UTF-16 units and
 * puts a surrogate pair before U+E000.
 */
export function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function keysOf(element: PathElement): [string, string][] {
  return Object.entries(element.key).sort(([a], [b]) => compareUtf8(a, b));
}

function badPath(problem: string): RequestRefusal {
  return new RequestRefusal("bad-path", `The path is not one gNMI can address: ${problem}. Nothing was sent.`);
}

const NAME = /^[^\s/[\]=\\\p{Cc}\p{Cf}]+$/u;

function checkedName(name: string, what: string): string {
  if (name === "") throw badPath(`${what} is empty`);
  if (!NAME.test(name)) throw badPath(`${what} holds a space, a control character or one of / [ ] = \\`);
  return name;
}

/** Key values by name, on an object without a prototype so a key may be called anything. */
function keyMap(pairs: Iterable<readonly [string, string]>): Record<string, string> {
  const map = Object.create(null) as Record<string, string>;
  for (const [name, value] of pairs) {
    if (name in map) throw badPath(`one list entry names the key ${visible(name)} twice`);
    map[name] = value;
  }
  return map;
}

/** A path of a read request, `/a/b[k=v]/c`, or the refusal that says what is wrong with it. */
export function parseRequestPath(text: string): Path {
  if (!text.isWellFormed()) throw badPath("it holds an unpaired surrogate");
  if (!text.startsWith("/")) throw badPath("it does not start with /");
  const elements: PathElement[] = [];
  let at = 1;
  while (at < text.length || (at === text.length && text.length > 1)) {
    const start = at;
    while (at < text.length && text[at] !== "/" && text[at] !== "[") at++;
    const name = checkedName(text.slice(start, at), "an element name");
    const pairs: [string, string][] = [];
    while (text[at] === "[") {
      const equals = text.indexOf("=", at);
      if (equals === -1) throw badPath("a [ is not followed by a key name and =");
      const key = checkedName(text.slice(at + 1, equals), "a key name");
      let value = "";
      at = equals + 1;
      while (at < text.length && text[at] !== "]") {
        if (text[at] === "\\") at++;
        if (at < text.length) value += text[at++];
      }
      if (at === text.length) throw badPath("a [ is never closed");
      at++;
      pairs.push([key, value]);
    }
    if (at < text.length && text[at] !== "/") throw badPath("a ] is followed by neither / nor [");
    elements.push({ name, key: keyMap(pairs) });
    // One past the separator; a path that ends in one then holds an empty element, which is refused above.
    if (at === text.length) break;
    at++;
  }
  return elements;
}

/** The path in the form a read request takes. */
export function requestPath(path: Path): string {
  return `/${path
    .map((element) =>
      keysOf(element).reduce(
        (text, [key, value]) => `${text}[${key}=${value.replace(/[\\\]]/g, "\\$&")}]`,
        element.name,
      ),
    )
    .join("/")}`;
}

const SEGMENT_MARKS = /[/%[\]=\p{Cc}\p{Cf}\u2028\u2029]/gu;

function percentEncoded(text: string): string {
  return text.replace(SEGMENT_MARKS, (mark) =>
    [...Buffer.from(mark, "utf8")].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
  );
}

/** One element as the Keys panel's segment. */
export function segment(element: PathElement): string {
  return keysOf(element).reduce(
    (text, [key, value]) => `${text}[${percentEncoded(key)}=${percentEncoded(value)}]`,
    percentEncoded(element.name),
  );
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw badPath("it holds a % that starts no character code");
  }
}

const SEGMENT = /^([^[\]=]+)((?:\[[^[\]=]+=[^[\]=]*\])*)$/u;

/** A path in the Keys panel's spelling, back. */
export function parseKeysPath(text: string): Path {
  if (!text.isWellFormed()) throw badPath("it holds an unpaired surrogate");
  return text.split("/").map((piece) => {
    const parts = SEGMENT.exec(piece);
    if (parts === null) throw badPath("a segment is not a name with [key=value] after it");
    const pairs = [...(parts[2] as string).matchAll(/\[([^=]+)=([^\]]*)\]/gu)].map(
      ([, key, value]): [string, string] => [decoded(key as string), decoded(value as string)],
    );
    return { name: decoded(parts[1] as string), key: keyMap(pairs) };
  });
}

function split(name: string): { readonly module?: string; readonly local: string } {
  const colon = name.indexOf(":");
  return colon <= 0 ? { local: name } : { module: name.slice(0, colon), local: name.slice(colon + 1) };
}

/** A node's name without its module prefix. */
export function localName(name: string): string {
  return split(name).local;
}

/** The module a name states, or undefined. */
export function moduleNamed(name: string): string | undefined {
  return split(name).module;
}

/** The module the last element belongs to, as far as the path says. */
export function moduleOf(path: Path): string | undefined {
  let module: string | undefined;
  for (const element of path) module = split(element.name).module ?? module;
  return module;
}

/** The name of a node inside `module`, without a prefix that repeats it. */
export function nameWithin(module: string | undefined, name: string): string {
  const own = split(name);
  return own.module !== undefined && own.module === module ? own.local : name;
}

/** `element` as a child of `parent`, without a prefix that repeats the parent's module. */
export function childOf(parent: Path, element: PathElement): PathElement {
  return { name: nameWithin(moduleOf(parent), element.name), key: element.key };
}

function sameKeys(a: PathElement, b: PathElement): boolean {
  const names = Object.keys(a.key);
  return (
    names.length === Object.keys(b.key).length && names.every((name) => name in b.key && a.key[name] === b.key[name])
  );
}

/**
 * Whether the path a target answered with starts with the one it was asked for.
 *
 * Targets leave prefixes out as they like, one even where the module changes, so an answered element without one is no
 * difference. An answered prefix is compared with the module asked for, which an element inherits where it names none.
 */
export function startsWithPath(answered: Path, asked: Path): boolean {
  if (answered.length < asked.length) return false;
  let module: string | undefined;
  return asked.every((element, index) => {
    const found = answered[index] as PathElement;
    const own = split(found.name);
    const wanted = split(element.name);
    module = wanted.module ?? module;
    return (
      own.local === wanted.local &&
      (own.module === undefined || module === undefined || own.module === module) &&
      sameKeys(found, element)
    );
  });
}

export function samePath(answered: Path, asked: Path): boolean {
  return answered.length === asked.length && startsWithPath(answered, asked);
}

/** `items` in the UTF-8 byte order of their paths, each with its path's text. */
export function byRequestPath<T extends { readonly path: Path }>(
  items: readonly T[],
): { readonly text: string; readonly item: T }[] {
  return items
    .map((item) => {
      const text = requestPath(item.path);
      return { text, item, bytes: Buffer.from(text, "utf8") };
    })
    .sort((a, b) => Buffer.compare(a.bytes, b.bytes));
}

/** The paths of one read as a sentence names them. */
export function askedText(paths: readonly Path[]): string {
  const [first] = paths;
  const text = visible(requestPath(first ?? []));
  const named = text.length > 300 ? `${text.slice(0, 300)}...` : text;
  return paths.length === 1 ? named : `${named} and ${paths.length - 1} more`;
}
