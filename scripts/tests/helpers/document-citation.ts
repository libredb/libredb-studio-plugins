/**
 * The matchers of `scripts/tests/guards/no-missing-document-citations.test.ts`: which document paths, section titles,
 * provider contract clause ids and libredb-studio-era package paths a tracked file cites, and which of them name
 * nothing the repository holds.
 *
 * A document path is repository-relative when its first directory is a top-level directory of the repository, or
 * when it opens with `./` or `../`; such a path names a tracked file as written, against the citing file's own
 * directory when it opens with a dot, or, inside a workspace package (`sdk/` or `providers/<name>/`), against that package,
 * since the package is the root its own code and tests name paths from. A path whose first directory is no
 * top-level directory of the repository is an upstream or archive path (an upstream repository's `doc/`, a packed
 * tarball's `package/`, a packed extension's `extension/`) and is not read; a path inside a URL, a glob or a
 * template substitution is not read either. A path pinned at a commit (`<path>@<sha>`, the form the parity ledger
 * records a retired file in) names the file as it stood at that commit, which `git show` reaches, and is not read
 * either.
 *
 * A section title cited after a document path, in the forms `docs/<name>.md, "Title"` and `docs/<name>.md ("Title"`,
 * is a heading of that document, word for word; the title of a path that names no tracked file is not read again.
 *
 * The provider contract has no clause ids: it is numbered by its own sections and says where each rule lives, so a
 * clause id (`C-n`, `M-n`, `S-n`, `E-n`, `V-n`) names nothing and the rule its sentence states is written out.
 *
 * A libredb-studio-era package path (`packages/provider-<name>/...`, of any file, the SDK's name being `sdk`) names
 * the layout this repository's packages had inside libredb-studio, before the split; here `packages` is no top-level
 * directory, so the document rule above would read such a path as upstream and skip it. Such a path is a finding
 * whose text is the path, with its successor here (`sdk/...` or `providers/<name>/...`), unless it is pinned at a
 * commit (`<path>@<sha>` or `<path> at <sha>`), which names the file in libredb-studio's history, or sits inside a
 * URL. A cited document under `docs/` or `packages/`, libredb-studio's top-level directories this repository has none
 * of, that names no file here is such a path too, the document rule above would skip it as upstream; its text names
 * its successor here where one exists (`sdk/CONTRACT.md` for the contract), and libredb-studio's document otherwise,
 * which a file cites by a commit-pinned URL.
 *
 * Every tracked text file is read whole, code and Markdown alike, since a comment, a docblock, a test title, a YAML
 * or JSON description and a runtime message all cite the same way. A file with a NUL byte is binary and not read.
 * Ported from libredb-studio's tests/helpers/document-citation.ts, with the libredb-studio-era path rule added.
 */
import { posix } from "node:path";
import { matchesAny } from "./repo-text-scope";

export type DocumentCitationRule = "missing-document" | "missing-heading" | "clause-id" | "studio-era-path";

export interface DocumentCitationFinding {
  readonly path: string;
  /** One-based line of the file. */
  readonly line: number;
  readonly rule: DocumentCitationRule;
  readonly text: string;
}

/** What the matchers know of the repository: its tracked files and the headings of each tracked document. */
export interface CitationContext {
  readonly tracked: ReadonlySet<string>;
  readonly topLevel: ReadonlySet<string>;
  /** The headings of a tracked Markdown document, as `markdownHeadings` reads them. */
  readonly headings: (document: string) => readonly string[];
}

/**
 * Never read: changelogs (release history quotes what each release said), lockfiles, published static assets,
 * recorded captures (a JSON file under a `tests/fixtures/` directory records what an upstream or a retired Studio
 * file said, word for word, and a test compares against it), and the vendored protocol and grammar sources, which
 * are upstream text.
 */
const EXCLUDED = matchesAny([
  "CHANGELOG.md",
  "**/CHANGELOG.md",
  "**/*.lock",
  "**/package-lock.json",
  "**/bun.lock",
  "**/tests/fixtures/**/*.json",
  "**/*.proto",
  "**/*.g4",
]);

/** True when the guard reads the tracked file at `path`; a binary file is told by its content, in `readsText`. */
export function citationScope(path: string): boolean {
  return !EXCLUDED(path);
}

/** True when the content is text: a binary file holds a NUL byte. */
export function readsText(content: string): boolean {
  return !content.includes("\0");
}

/**
 * A `.md` path with at least one directory, not inside a URL, a glob, a placeholder or a template substitution: the
 * character before it is none of those a longer path, a URL or a substitution would put there.
 */
const DOCUMENT_PATH = /(?<![\w./<>*{}$@:\\-])((?:\.\.?\/)*(?:[\w@.-]+\/)+[\w@.-]+\.md)(?![\w/-])/g;

/** A commit after a document path, `@` and seven to forty hex digits: the path names the file at that commit. */
const PINNED = /^@[0-9a-f]{7,40}(?!\w)/;

/**
 * A libredb-studio-era package path, `packages/provider-<name>` and any path below it, not inside a URL or a longer
 * path: the character before it is none a URL or a longer path would put there.
 */
const STUDIO_ERA_PATH = /(?<![\w./<>*{}$@:\\-])packages\/provider-([a-z0-9-]+)((?:\/[\w.-]+)*\/?)/g;

/** A commit after a libredb-studio-era path, `@<sha>` or ` at <sha>`: the path names the file in Studio's history. */
const STUDIO_PINNED = /^`?(?:@|,? at )[0-9a-f]{7,40}(?!\w)/;

/** libredb-studio's top-level directories this repository has none of, whose documents a file may still cite. */
const STUDIO_DOCUMENT_ROOTS: ReadonlySet<string> = new Set(["docs", "packages"]);

/** The libredb-studio documents whose successor is a document here. */
const STUDIO_DOCUMENT_SUCCESSORS: Readonly<Record<string, string>> = {
  "docs/providers/CONTRACT.md": "sdk/CONTRACT.md",
};

/** The path here that a libredb-studio-era package path's file moved to. */
export function studioEraSuccessor(name: string, rest: string): string {
  return `${name === "sdk" ? "sdk" : `providers/${name}`}${rest}`;
}

/** A section title after a document path: `, "Title"` or ` ("Title"`, past the path's closing backtick. */
const TITLE_AFTER = /^`?(?:,\s*|\s*\(\s*)"([^"\n]+)"/;

/** A provider contract clause id: a family letter, a hyphen and a number, standing alone (a sentence may end after it). */
const CLAUSE_ID = /(?<![\w./-])[CMSEV]-\d+[a-z]?(?![\w-]|\.\w)/g;

/** The headings of a Markdown document outside its fences, each as written after its `#` marks. */
export function markdownHeadings(source: string): string[] {
  const headings: string[] = [];
  let fenced = false;
  for (const line of source.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced) {
      const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
      if (match !== null) headings.push(match[1]);
    }
  }
  return headings;
}

/** The context of a tracked file list, reading a document's headings through `read` once each. */
export function citationContext(tracked: readonly string[], read: (path: string) => string): CitationContext {
  const files = new Set(tracked);
  const topLevel = new Set(
    tracked.filter((file) => file.includes("/")).map((file) => file.slice(0, file.indexOf("/"))),
  );
  const cache = new Map<string, readonly string[]>();
  return {
    tracked: files,
    topLevel,
    headings: (document) => {
      let headings = cache.get(document);
      if (headings === undefined) {
        headings = markdownHeadings(read(document));
        cache.set(document, headings);
      }
      return headings;
    },
  };
}

/**
 * The tracked document a cited path names from the file at `path`, `null` when it names none, or `undefined` when
 * the path is not repository-relative and so not read.
 */
export function resolveDocument(path: string, cited: string, context: CitationContext): string | null | undefined {
  if (cited.startsWith("./") || cited.startsWith("../")) {
    const beside = posix.normalize(posix.join(posix.dirname(path), cited));
    if (context.tracked.has(beside)) return beside;
    const fromRoot = posix.normalize(cited);
    return context.tracked.has(fromRoot) ? fromRoot : null;
  }
  const pkg = /^(?:sdk|providers\/[^/]+)\//.exec(path)?.[0];
  if (pkg !== undefined && context.tracked.has(`${pkg}${cited}`)) return `${pkg}${cited}`;
  if (context.tracked.has(cited)) return cited;
  const first = cited.slice(0, cited.indexOf("/"));
  if (!context.topLevel.has(first)) return undefined;
  return null;
}

/** The citations in one tracked file that name no document, no heading of their document, or a clause id. */
export function documentCitationFindings(
  path: string,
  source: string,
  context: CitationContext,
): DocumentCitationFinding[] {
  if (!citationScope(path) || !readsText(source)) return [];
  const found: DocumentCitationFinding[] = [];
  source.split("\n").forEach((text, index) => {
    const add = (rule: DocumentCitationRule, cited: string): void => {
      found.push({ path, line: index + 1, rule, text: cited });
    };
    for (const match of text.matchAll(DOCUMENT_PATH)) {
      const cited = match[1];
      const after = text.slice(match.index + match[0].length);
      if (PINNED.test(after)) continue;
      const document = resolveDocument(path, cited, context);
      if (document === null) add("missing-document", cited);
      if (
        document === undefined &&
        STUDIO_DOCUMENT_ROOTS.has(cited.slice(0, cited.indexOf("/"))) &&
        !cited.startsWith("packages/provider-") &&
        !STUDIO_PINNED.test(after)
      ) {
        const successor = STUDIO_DOCUMENT_SUCCESSORS[cited];
        add(
          "studio-era-path",
          `${cited} (${successor === undefined ? "libredb-studio's document" : `here ${successor}`})`,
        );
      }
      if (typeof document !== "string") continue;
      const title = TITLE_AFTER.exec(after);
      if (title !== null && !context.headings(document).includes(title[1]))
        add("missing-heading", `${cited}, "${title[1]}"`);
    }
    for (const match of text.matchAll(CLAUSE_ID)) add("clause-id", match[0]);
    for (const match of text.matchAll(STUDIO_ERA_PATH)) {
      // A sentence's full stop after the path is no part of it.
      const cited = match[0].replace(/\.+$/, "");
      const rest = match[2].replace(/\.+$/, "");
      if (STUDIO_PINNED.test(text.slice(match.index + cited.length).replace(/^\.+/, ""))) continue;
      add("studio-era-path", `${cited} (here ${studioEraSuccessor(match[1], rest)})`);
    }
  });
  return found;
}
