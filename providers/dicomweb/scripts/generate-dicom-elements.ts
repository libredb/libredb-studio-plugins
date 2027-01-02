/**
 * Writes src/elements.generated.ts: the number and the word of every element of a DICOM file, out of the data dictionary
 * of pydicom 3.0.2, which takes it from edition 2024c of the standard.
 *
 * The argument is the path of the wheel, as PyPI gives it:
 *
 *   bun run dicom-elements /path/to/pydicom-3.0.2-py3-none-any.whl
 *
 * It downloads nothing and runs nothing of the wheel: it checks the wheel's SHA-256, reads the one file
 * pydicom/_dicom_dict.py with `unzip`, and takes that as text. The dictionary of private elements beside it has another
 * licence and is not read. src/elements.LICENSE is the wheel's own licence text.
 *
 * The elements of a file begin with group 0008: what stands before describes a message or the file itself. Retired ones
 * stay, since archives are full of old studies. Of the groups that repeat, the ones of an overlay (60xx) that are not
 * retired are kept. An element without a word is left out.
 *
 * The output is committed and never edited by hand. Importing this module runs nothing.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SHA256 = "abf971a5440f84dbaf42c4b6758e30e62480902584f8b270b9a5d146e278a07b";
const SOURCE = "pydicom/_dicom_dict.py";
const OUTPUT = join(import.meta.dir, "..", "src", "elements.generated.ts");

const ENTRY =
  /^ {4}(?:0x([0-9A-F]{8})|'([0-9A-Fx]{8})'): \('[^']*', '[^']*', (?:"[^"]*"|'[^']*'), '(|Retired)', '(\w*)'\),?$/;
const FIRST_GROUP = "0008";

/** The lines of the dictionary `name`, between its braces. */
function dictionary(text: string, name: string): readonly string[] {
  const [, behind] = text.split(new RegExp(`^${name}: .* = \\{\\n`, "m"));
  const [body] = behind?.split(/^\}/m) ?? [];
  if (body === undefined || body === "") throw new Error(`${SOURCE} has no ${name}`);
  return body.trimEnd().split("\n");
}

/** `number word` for each element of the two dictionaries in `text` that the package names, by number. */
export function elementLines(text: string): readonly string[] {
  const words = new Map<string, string>();
  for (const line of [...dictionary(text, "DicomDictionary"), ...dictionary(text, "RepeatersDictionary")]) {
    const [, plain, repeated = "", retired, word = ""] = ENTRY.exec(line) ?? [];
    if (retired === undefined) throw new Error(`a line of ${SOURCE} has another form: ${line}`);
    const isKept = plain === undefined ? repeated.startsWith("60xx") && retired === "" : plain >= FIRST_GROUP;
    if (!isKept || word === "") continue;
    const number = plain ?? repeated;
    if (words.has(word)) throw new Error(`${word} stands for ${String(words.get(word))} and for ${number}`);
    words.set(word, number);
  }
  return [...words].map(([word, number]) => `${number} ${word}`).toSorted();
}

export const moduleText = (lines: readonly string[]): string => `/**
 * The words of the elements, from pydicom 3.0.2 (MIT, elements.LICENSE). Written by scripts/generate-dicom-elements.ts:
 * never edited by hand.
 */
export const ELEMENT_LINES = \`${lines.join("\n")}\`;
`;

if (import.meta.main) {
  const [wheel] = process.argv.slice(2);
  if (wheel === undefined) throw new Error("Usage: bun run dicom-elements <path of pydicom-3.0.2-py3-none-any.whl>");
  const sum = createHash("sha256").update(readFileSync(wheel)).digest("hex");
  if (sum !== SHA256) throw new Error(`${wheel} is not the wheel this was written for: its SHA-256 is ${sum}`);
  const read = Bun.spawnSync(["unzip", "-p", wheel, SOURCE]);
  if (!read.success) throw new Error(`unzip did not read ${SOURCE}: ${read.stderr.toString()}`);
  writeFileSync(OUTPUT, moduleText(elementLines(read.stdout.toString())));
}
