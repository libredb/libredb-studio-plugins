/**
 * The logos of the products list (products.ts): at most one file for a product, `catalog/logos/<product id>.<ext>`,
 * which the release packs into `@libredb/provider-catalog`, so the `logo` of a row is an address in the very version
 * that states it.
 *
 * An engine always has a file: the logo of its project, or a generic icon of LibreDB's own, which `bun run
 * products:write` draws from the icon shapes of the engine's manifest. A compatible product may have none.
 * `catalog/logo-sources.json` states where each file comes from, since a company's logo is that company's.
 *
 * Sites show these files, so each one is held to be a picture and nothing else. An SVG is read tag by tag against a
 * closed list of elements and attributes, and whatever the reader does not know is refused: a script, a style, an event
 * attribute, a link, an entity or a document type is no part of the form.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CATALOG_DIRECTORY, CATALOG_NAME } from "./catalog";
import type { ProductManifest, ProductRow } from "./products";

/** The logo files, by their product's id. */
export const LOGOS_DIRECTORY = `${CATALOG_DIRECTORY}/logos`;

/** Where each logo file comes from, by its product's id. */
export const LOGO_SOURCES_FILE = `${CATALOG_DIRECTORY}/logo-sources.json`;

/** The source of an icon LibreDB drew itself, which is not the logo of the product. */
export const GENERIC_ICON = "LibreDB: generic icon";

/** The most bytes one logo may have: the largest had 10,803 on 2026-12-30. */
const FILE_BYTE_CAP = 16 * 1024;

/** The most bytes all logos may have together: they had about 150 KB on 2026-12-30. */
const TOTAL_BYTE_CAP = 512 * 1024;

const EXTENSIONS = ["svg", "png", "jpg"] as const;
const LOGO_FILE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.(svg|png|jpg)$/;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const STROKE = "#334155";

/** The first bytes of a raster file, by its extension. */
const SIGNATURES: Readonly<Record<string, readonly number[]>> = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpg: [0xff, 0xd8, 0xff],
};

const SVG_ELEMENTS: readonly string[] = [
  ...["svg", "title", "defs", "linearGradient", "stop"],
  ...["path", "circle", "ellipse", "rect", "polyline"],
];

const SVG_ATTRIBUTES: readonly string[] = [
  ...["xmlns", "viewBox", "role", "id", "d", "points", "cx", "cy", "r", "rx", "ry", "x", "y", "width", "height"],
  ...["fill", "fill-rule", "clip-rule", "opacity", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin"],
  ...["x1", "x2", "y1", "y2", "offset", "stop-color", "gradientTransform", "gradientUnits"],
];

/** One tag: its slash, its name, its attributes in double quotes and its closing slash. */
const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:[ \t\r\n]+[A-Za-z_][\w:.-]*="[^"<]*")*)[ \t\r\n]*(\/?)>/y;

/** What XML 1.0 allows nowhere in a text: a control character, a noncharacter and the end of a CDATA section. */
const NOT_XML = /[^\t\n\r\u0020-\uFFFD]|\]\]>/;

/** What an SVG file holds beside a picture, or null: the first tag, attribute, value or text outside the form. */
export function svgProblem(svg: string): string | null {
  const refused = /[&\\]|<[!?]/.exec(svg);
  if (refused !== null) {
    return `it holds ${refused[0]}, and an entity, an escape, a comment and a document type are refused`;
  }
  const unread = NOT_XML.exec(svg);
  if (unread !== null) return `it holds ${JSON.stringify(unread[0])}, which no browser reads in an SVG`;
  const open: string[] = [];
  let at = 0;
  let roots = 0;
  while (at < svg.length) {
    if (svg[at] !== "<") {
      const next = svg.indexOf("<", at);
      const end = next === -1 ? svg.length : next;
      const text = svg.slice(at, end).trim();
      if (text !== "" && open.at(-1) !== "title") {
        return `it holds the text ${JSON.stringify(text.slice(0, 40))} outside of a title`;
      }
      at = end;
      continue;
    }
    TAG.lastIndex = at;
    const tag = TAG.exec(svg);
    if (tag === null) return `it is not well-formed at ${JSON.stringify(svg.slice(at, at + 40))}`;
    at = TAG.lastIndex;
    const [, closing, name = "", attributes = "", empty] = tag;
    if (closing === "/") {
      if (open.pop() !== name || attributes !== "" || empty === "/") return `it is not well-formed at </${name}>`;
      continue;
    }
    if (!SVG_ELEMENTS.includes(name)) return `it holds the element <${name}>`;
    if (open.length === 0) {
      roots += 1;
      if (name !== "svg" || roots > 1) return "it is not one <svg> element";
      if (!attributes.includes(` xmlns="${SVG_NAMESPACE}"`)) return `its <svg> has no xmlns="${SVG_NAMESPACE}"`;
    }
    const problem = attributesProblem(name, attributes);
    if (problem !== null) return problem;
    if (empty !== "/") open.push(name);
  }
  if (roots === 0) return "it holds no <svg>";
  return open.length > 0 ? `it is not well-formed: <${open.at(-1)}> is not closed` : null;
}

/** The first attribute of an element that the form does not have, or whose value may reach out of the file. */
function attributesProblem(element: string, attributes: string): string | null {
  const names = new Set<string>();
  for (const [, name = "", value = ""] of attributes.matchAll(/([\w:.-]+)="([^"]*)"/g)) {
    if (names.has(name)) return `it is not well-formed: <${element}> states ${name} twice`;
    names.add(name);
    if (!SVG_ATTRIBUTES.includes(name)) return `it holds the attribute ${name} on <${element}>`;
    const isTransform = name === "gradientTransform" && !/url/i.test(value);
    if (value.includes("(") && !isTransform && !/^url\(#[\w-]+\)$/.test(value)) {
      return `it holds ${name}="${value}", and only url(#<id>) of the file itself is read`;
    }
  }
  return null;
}

/** What is wrong with the bytes of a logo of this extension, or null. */
function contentProblem(extension: string, bytes: Uint8Array): string | null {
  if (bytes.length > FILE_BYTE_CAP) return `it has ${bytes.length} bytes, over the ${FILE_BYTE_CAP} a logo may have`;
  const signature = SIGNATURES[extension];
  if (signature === undefined) return svgProblem(Buffer.from(bytes).toString("utf8"));
  return signature.every((byte, index) => bytes[index] === byte)
    ? null
    : `its first bytes are not those of a ${extension} file: give it the extension of what it is`;
}

/** The sources in `text`, by product id. */
export function readLogoSources(text: string): Readonly<Record<string, string>> {
  const sources: unknown = JSON.parse(text);
  if (
    typeof sources !== "object" ||
    sources === null ||
    Array.isArray(sources) ||
    !Object.values(sources).every((source) => typeof source === "string" && source.trim() !== "")
  ) {
    throw new Error(`${LOGO_SOURCES_FILE} is not an object of sources by product id`);
  }
  if (logoSourcesText(sources as Record<string, string>) !== text) {
    throw new Error(`${LOGO_SOURCES_FILE} is not in its form: a line for each id, sorted, each once`);
  }
  return sources as Record<string, string>;
}

/** The sources' text: a line for each id, in code unit order. */
export function logoSourcesText(sources: Readonly<Record<string, string>>): string {
  const sorted = Object.entries(sources).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`;
}

/**
 * The logo file of each product of `rows` that has one, by product id, read from the repository at `root`: refused with
 * every problem, each naming what to write where.
 */
export function readLogos(root: string, rows: readonly ProductRow[]): ReadonlyMap<string, string> {
  const sources = readLogoSources(readFileSync(path.join(root, LOGO_SOURCES_FILE), "utf8"));
  const logos = new Map<string, string>();
  const problems: string[] = [];
  let total = 0;
  for (const file of readdirSync(path.join(root, LOGOS_DIRECTORY)).sort()) {
    const at = `${LOGOS_DIRECTORY}/${file}`;
    const [, id, extension] = LOGO_FILE.exec(file) ?? [];
    if (id === undefined || extension === undefined) {
      problems.push(`${at}: name it <product id>.svg, .png or .jpg`);
      continue;
    }
    if (!rows.some((row) => row.id === id)) problems.push(`${at}: no product has the id "${id}": take the file out`);
    const other = logos.get(id);
    if (other !== undefined) problems.push(`${at}: ${other} is the logo of "${id}" already: keep one of them`);
    logos.set(id, file);
    const bytes = readFileSync(path.join(root, at));
    total += bytes.length;
    const problem = contentProblem(extension, bytes);
    if (problem !== null) problems.push(`${at}: ${problem}`);
    const source = sources[id];
    if (source === undefined) {
      problems.push(
        `${at}: ${LOGO_SOURCES_FILE} has no "${id}": add the line with the page or the icon set it is from`,
      );
    } else if (source === GENERIC_ICON && !bytes.includes(`stroke="${STROKE}"`)) {
      problems.push(
        `${at}: ${LOGO_SOURCES_FILE} calls it a generic icon, and it is not drawn as one: state its source`,
      );
    }
  }
  if (total > TOTAL_BYTE_CAP) {
    problems.push(`${LOGOS_DIRECTORY}: the files have ${total} bytes, over the ${TOTAL_BYTE_CAP} all of them may have`);
  }
  for (const { id, kind, engine } of rows) {
    if (kind === "engine" && !logos.has(id)) {
      problems.push(
        `${LOGOS_DIRECTORY}: the engine "${engine}" has no file of its id "${id}": run \`bun run products:write\``,
      );
    }
  }
  for (const id of Object.keys(sources)) {
    if (!logos.has(id))
      problems.push(`${LOGO_SOURCES_FILE}: "${id}" has no file in ${LOGOS_DIRECTORY}: take the line out`);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return logos;
}

/** The address of a logo file in the catalog's own version. */
export function logoAddress(catalogVersion: string, file: string): string {
  return `https://cdn.jsdelivr.net/npm/${CATALOG_NAME}@${catalogVersion}/logos/${file}`;
}

/**
 * The generic icon of an engine: the shapes its manifest states, in the frame and with the stroke Studio gives them. Its
 * title writes "and" for an ampersand, since an entity is no part of the form (`svgProblem`); what else the form does
 * not have is refused.
 */
export function genericIcon({ displayName, presentation }: ProductManifest["engines"][number]): string {
  const shapes = presentation.icon.shapes.flatMap((shape) =>
    Object.entries(shape).map(([element, attributes]) => {
      const written = Object.entries(attributes).map(
        ([name, value]) => `${name}="${String(value === "currentColor" ? STROKE : value)}"`,
      );
      return `<${element} ${written.join(" ")}/>`;
    }),
  );
  const title = `${displayName.replaceAll("&", "and")} (generic mark)`;
  const icon = `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 24 24" fill="none" stroke="${STROKE}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><title>${title}</title>${shapes.join("")}</svg>\n`;
  const problem = svgProblem(icon);
  if (problem !== null) {
    throw new Error(
      `the generic icon of ${JSON.stringify(displayName)} cannot be drawn, since ${problem}: put a picture of it into ${LOGOS_DIRECTORY} by hand`,
    );
  }
  return icon;
}

/** The generic icon of each engine of `rows` that has no logo file under `root`, by the row's id. */
export function missingIcons(
  root: string,
  rows: readonly ProductRow[],
  manifests: readonly ProductManifest[],
): ReadonlyMap<string, string> {
  const engines = manifests.flatMap((manifest) => manifest.engines);
  const hasFile = (id: string): boolean =>
    EXTENSIONS.some((extension) => existsSync(path.join(root, LOGOS_DIRECTORY, `${id}.${extension}`)));
  return new Map(
    rows
      .filter(({ id, kind }) => kind === "engine" && !hasFile(id))
      .flatMap((row) => engines.filter(({ id }) => id === row.engine).map((engine) => [row.id, genericIcon(engine)])),
  );
}
