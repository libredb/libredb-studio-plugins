/**
 * The logos of the published list (scripts/release/logos.ts): which files a product may have, what a file may hold,
 * the source each one states, the generic icon an engine's manifest draws, and the repository's own files held to all
 * of them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  GENERIC_ICON,
  genericIcon,
  LOGO_SOURCES_FILE,
  LOGOS_DIRECTORY,
  logoSourcesText,
  readLogos,
  readLogoSources,
  svgProblem,
} from "../../release/logos";
import {
  PRODUCT_FACTS_FILE,
  type ProductRow,
  productRows,
  readProductFacts,
  workspaceProviders,
} from "../../release/products";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const row = (id: string, kind: ProductRow["kind"]): ProductRow => ({
  id,
  name: id,
  kind,
  engine: "store",
  category: "SQL",
  package: "@libredb/provider-store",
  version: "1.2.3",
  location: "external",
  tested: [],
});
const ROWS = [row("store", "engine"), row("other-store", "compatible"), row("third", "compatible")];

const svg = (inside: string, attributes = ""): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"${attributes}>${inside}</svg>`;
const PICTURE = svg('<path d="M1 1h2"/>');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

/** A repository with these logo files and, unless given, a source for each id they name. */
function plant(files: Record<string, string | Uint8Array>, sources?: Record<string, string>): string {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "logos-"));
  temporaries.push(root);
  mkdirSync(path.join(root, LOGOS_DIRECTORY), { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(root, LOGOS_DIRECTORY, file), content);
  const stated = Object.fromEntries(
    Object.keys(files).map((file) => [file.split(".")[0], "https://example.test/brand"]),
  );
  writeFileSync(path.join(root, LOGO_SOURCES_FILE), logoSourcesText(sources ?? stated));
  return root;
}

function problems(files: Record<string, string | Uint8Array>, sources?: Record<string, string>): string[] {
  try {
    readLogos(plant(files, sources), ROWS);
    return [];
  } catch (error) {
    return (error as Error).message.split("\n");
  }
}

describe("the files", () => {
  test("a product has the file of its id, whatever of the three forms, and a compatible one may have none", () => {
    const root = plant({ "store.svg": PICTURE, "other-store.png": PNG });
    expect([...readLogos(root, ROWS)].sort()).toEqual([
      ["other-store", "other-store.png"],
      ["store", "store.svg"],
    ]);
    expect(problems({ "store.jpg": JPG })).toEqual([]);
  });

  test("an engine without a file is refused, and so are a file of no product, a second file and another name", () => {
    expect(problems({})).toEqual([
      `${LOGOS_DIRECTORY}: the engine "store" has no file of its id "store": run \`bun run products:write\``,
    ]);
    expect(problems({ "store.svg": PICTURE, "gone.svg": PICTURE })).toEqual([
      `${LOGOS_DIRECTORY}/gone.svg: no product has the id "gone": take the file out`,
    ]);
    expect(problems({ "store.png": PNG, "store.svg": PICTURE })).toEqual([
      `${LOGOS_DIRECTORY}/store.svg: store.png is the logo of "store" already: keep one of them`,
    ]);
    for (const name of ["Third.svg", "third.webp", "third.min.svg", "third"]) {
      expect(problems({ "store.svg": PICTURE, [name]: PICTURE }, { store: "https://example.test/brand" })).toEqual([
        `${LOGOS_DIRECTORY}/${name}: name it <product id>.svg, .png or .jpg`,
      ]);
    }
  });

  test("a raster whose first bytes are not those of its extension is refused", () => {
    expect(problems({ "store.svg": PICTURE, "third.png": JPG, "other-store.jpg": PNG })).toEqual([
      `${LOGOS_DIRECTORY}/other-store.jpg: its first bytes are not those of a jpg file: give it the extension of what it is`,
      `${LOGOS_DIRECTORY}/third.png: its first bytes are not those of a png file: give it the extension of what it is`,
    ]);
  });

  test("a file over 16 KiB is refused, and so are all of them over 512 KiB together", () => {
    const large = Buffer.concat([PNG, Buffer.alloc(16 * 1024 - PNG.length)]);
    expect(problems({ "store.png": large })).toEqual([]);
    expect(problems({ "store.png": Buffer.concat([large, Buffer.alloc(1)]) })).toEqual([
      `${LOGOS_DIRECTORY}/store.png: it has 16385 bytes, over the 16384 a logo may have`,
    ]);
    const rows = Array.from({ length: 33 }, (_, index) => row(`engine${index}`, "engine"));
    const root = plant(Object.fromEntries(rows.map(({ id }) => [`${id}.png`, large])));
    expect(() => readLogos(root, rows)).toThrow(
      `${LOGOS_DIRECTORY}: the files have 540672 bytes, over the 524288 all of them may have`,
    );
  });
});

describe("the sources", () => {
  test("a logo without its source, a source without a logo and a logo called a generic icon are refused", () => {
    expect(problems({ "store.svg": PICTURE }, {})).toEqual([
      `${LOGOS_DIRECTORY}/store.svg: ${LOGO_SOURCES_FILE} has no "store": add the line with the page or the icon set it is from`,
    ]);
    expect(problems({ "store.svg": PICTURE }, { store: "a page", third: "a page" })).toEqual([
      `${LOGO_SOURCES_FILE}: "third" has no file in ${LOGOS_DIRECTORY}: take the line out`,
    ]);
    expect(problems({ "store.svg": PICTURE }, { store: GENERIC_ICON })).toEqual([
      `${LOGOS_DIRECTORY}/store.svg: ${LOGO_SOURCES_FILE} calls it a generic icon, and it is not drawn as one: state its source`,
    ]);
  });

  test("a file of another shape or form is refused", () => {
    for (const text of ["[]", "null", '"a"', '{ "a": 1 }', '{ "a": " " }']) {
      expect(() => readLogoSources(text)).toThrow(`${LOGO_SOURCES_FILE} is not an object of sources by product id`);
    }
    for (const text of ['{\n  "b": "x",\n  "a": "x"\n}\n', '{\n  "a": "x",\n  "a": "x"\n}\n', '{ "a": "x" }\n']) {
      expect(() => readLogoSources(text)).toThrow(`${LOGO_SOURCES_FILE} is not in its form`);
    }
  });
});

describe("an SVG", () => {
  test("that is a picture is read: shapes, a title, a gradient of its own", () => {
    for (const picture of [
      PICTURE,
      `${PICTURE}\n`,
      svg('<title>A "store" (generic mark)</title><g/>'.replace("<g/>", '<circle cx="1" cy="1" r="1"></circle>')),
      svg(
        '<defs><linearGradient id="a" gradientTransform="matrix(1 0 0 1 0 0)"><stop offset="0"/></linearGradient></defs><path fill="url(#a)" d="M0 0"/>',
      ),
    ]) {
      expect(svgProblem(picture)).toBeNull();
    }
  });

  const cases: readonly [name: string, text: string, problem: string][] = [
    ["a script", svg("<script>alert(1)</script>"), "it holds the element <script>"],
    ["a script of a prefixed name", svg("<svg:script/>"), "it holds the element <svg:script>"],
    ["foreign content", svg("<foreignObject/>"), "it holds the element <foreignObject>"],
    ["a style", svg("<style>@import url(https://example.test/a.css);</style>"), "it holds the element <style>"],
    ["an image", svg('<image href="https://example.test/a.png"/>'), "it holds the element <image>"],
    ["an animation", svg("<set/>"), "it holds the element <set>"],
    ["an event attribute", svg("", ' onload="alert(1)"'), "it holds the attribute onload on <svg>"],
    ["one in upper case", svg('<path ONCLICK="alert(1)"/>'), "it holds the attribute ONCLICK on <path>"],
    ["a style attribute", svg('<path style="fill:red"/>'), "it holds the attribute style on <path>"],
    ["a reference", svg('<path href="#a"/>'), "it holds the attribute href on <path>"],
    ["an xlink reference", svg('<path xlink:href="https://a.test"/>'), "it holds the attribute xlink:href on <path>"],
    ["a url of elsewhere", svg('<path fill="url(https://a.test/#a)"/>'), 'it holds fill="url(https://a.test/#a)"'],
    ["one in upper case", svg('<path fill="URL(//a.test)"/>'), 'it holds fill="URL(//a.test)"'],
    [
      "one in a transform",
      svg('<path gradientTransform="url(//a.test)"/>'),
      'it holds gradientTransform="url(//a.test)"',
    ],
    ["a document type", `<!DOCTYPE svg>${PICTURE}`, "it holds <!"],
    ["a comment", svg("<!-- a -->"), "it holds <!"],
    ["a processing instruction", `<?xml-stylesheet href="a.css"?>${PICTURE}`, "it holds <?"],
    ["an entity", svg("<title>&a;</title>"), "it holds &"],
    ["a control character", svg("<title>\u0001</title>"), 'it holds "\\u0001", which no browser reads in an SVG'],
    ["the end of a CDATA section", svg("<title>]]></title>"), 'it holds "]]>", which no browser reads in an SVG'],
    ["a space XML does not know", svg('<path\u00A0d="M0"/>'), "it is not well-formed at"],
    ["an escape of CSS", svg('<path fill="\\75rl(//a.test)"/>'), "it holds \\"],
    ["text", svg("text"), 'it holds the text "text" outside of a title'],
    ["another namespace", '<svg xmlns="http://www.w3.org/1999/xhtml"/>', "its <svg> has no xmlns="],
    ["another root", "<path/>", "it is not one <svg> element"],
    ["two roots", PICTURE + PICTURE, "it is not one <svg> element"],
    ["nothing", "", "it holds no <svg>"],
    ["an element left open", '<svg xmlns="http://www.w3.org/2000/svg">', "it is not well-formed: <svg> is not closed"],
    ["elements that cross", svg("<defs><title></defs></title>"), "it is not well-formed at </defs>"],
    ["an attribute twice", svg('<path d="M0" d="M1"/>'), "it is not well-formed: <path> states d twice"],
    ["an attribute without quotes", svg("<path d=M0/>"), "it is not well-formed at"],
  ];
  test.each(cases)("with %s is refused", (_, text, problem) => {
    expect(svgProblem(text)).toStartWith(problem);
    expect(problems({ "store.svg": text })[0]).toStartWith(`${LOGOS_DIRECTORY}/store.svg: ${problem}`);
  });
});

describe("the generic icon", () => {
  const engine = (displayName: string, d: string): Parameters<typeof genericIcon>[0] => ({
    id: "store",
    displayName,
    location: "external",
    presentation: {
      icon: {
        shapes: [{ path: { d } }, { circle: { cx: 4, cy: 5, r: 1.2, fill: "currentColor", stroke: "none" } }],
      },
    },
  });

  test("holds the manifest's shapes, with the stroke for the current colour, and a title every reader accepts", () => {
    const icon = genericIcon(engine("Bits & Stores", "M1 1"));
    expect(icon).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#334155" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><title>Bits and Stores (generic mark)</title><path d="M1 1"/><circle cx="4" cy="5" r="1.2" fill="#334155" stroke="none"/></svg>\n',
    );
    expect(svgProblem(icon)).toBeNull();
  });

  test("that the check would refuse is not drawn, and the message says what to do", () => {
    for (const refused of [engine("Store <1>", "M1 1"), engine("Store", 'M1 1"')]) {
      expect(() => genericIcon(refused)).toThrow(
        /^the generic icon of "Store[^]*" cannot be drawn, since .*: put a picture of it into catalog\/logos by hand$/,
      );
    }
  });
});

test("the repository's own logos: every engine has one, each is a picture, and each states its source", () => {
  const providers = workspaceProviders(REPOSITORY_ROOT);
  const facts = readProductFacts(readFileSync(path.join(REPOSITORY_ROOT, PRODUCT_FACTS_FILE), "utf8"), providers);
  const rows = productRows(providers, facts);
  const engines = rows.filter(({ kind }) => kind === "engine");
  expect(readLogos(REPOSITORY_ROOT, rows).size).toBeGreaterThanOrEqual(engines.length);
});

test("a mark of the Apache Software Foundation states the licence Simple Icons gives that icon, not the set's", () => {
  const sources = Object.values(readLogoSources(readFileSync(path.join(REPOSITORY_ROOT, LOGO_SOURCES_FILE), "utf8")));
  const marks = sources.filter((source) => source.includes(", icons/apache"));
  expect(marks.length).toBeGreaterThan(0);
  for (const mark of marks) expect(mark).toMatch(/^Simple Icons [\d.]+ \(Apache-2\.0\), /);
});

test("each generic icon of an engine is the one its manifest draws", () => {
  const read = (file: string): string => readFileSync(path.join(REPOSITORY_ROOT, file), "utf8");
  const providers = workspaceProviders(REPOSITORY_ROOT);
  const engines = providers.flatMap(({ manifest }) => manifest.engines);
  const sources = readLogoSources(read(LOGO_SOURCES_FILE));
  const changed = productRows(providers, readProductFacts(read(PRODUCT_FACTS_FILE), providers))
    .filter(({ id, kind }) => kind === "engine" && sources[id] === GENERIC_ICON)
    .filter((row) => {
      const engine = engines.find(({ id }) => id === row.engine) as (typeof engines)[number];
      return read(`${LOGOS_DIRECTORY}/${row.id}.svg`) !== genericIcon(engine);
    })
    .map(({ id }) => `delete ${LOGOS_DIRECTORY}/${id}.svg and run \`bun run products:write\``);
  expect(changed).toEqual([]);
});
