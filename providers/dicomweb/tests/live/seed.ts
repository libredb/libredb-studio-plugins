/**
 * The made-up studies of the live check, written as DICOM files without a library and sent as an archive takes them:
 * names in several spellings and character sets, sequences, private elements, bytes, and a series of many instances.
 * Every person in them is invented.
 */
import { ask, type Archive } from "./stack";

type Value = string | number | readonly (string | number)[] | Uint8Array | readonly Elements[];
type Elements = Readonly<Record<string, readonly [vr: string, value: Value]>>;

const TEXTS = new Set(["PN", "LO", "SH", "ST", "LT", "UT", "UC"]);
/** The types whose length takes four bytes. */
const LONG = new Set(["OB", "OW", "SQ", "UN", "UT", "UC", "UR"]);
const PADDED_WITH_ZERO = new Set(["UI", "OB", "UN"]);

const tagOf = (number: string): Buffer => {
  const tag = Buffer.alloc(4);
  tag.writeUInt16LE(Number.parseInt(number.slice(0, 4), 16), 0);
  tag.writeUInt16LE(Number.parseInt(number.slice(4), 16), 2);
  return tag;
};
const uint32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

function valueOf(vr: string, value: Value, encoding: BufferEncoding): Buffer {
  if (value instanceof Uint8Array) return Buffer.from(value);
  const values = Array.isArray(value) ? value : [value];
  if (vr === "SQ") {
    return Buffer.concat(
      (values as readonly Elements[]).flatMap((item) => {
        const inside = written(item, encoding);
        return [tagOf("FFFEE000"), uint32(inside.length), inside];
      }),
    );
  }
  if (vr === "US" || vr === "FD") {
    return Buffer.concat(
      values.map((each) => {
        const bytes = Buffer.alloc(vr === "US" ? 2 : 8);
        if (vr === "US") bytes.writeUInt16LE(Number(each));
        else bytes.writeDoubleLE(Number(each));
        return bytes;
      }),
    );
  }
  if (vr === "UL") return uint32(Number(value));
  return Buffer.from(values.join("\\"), TEXTS.has(vr) ? encoding : "latin1");
}

function elementOf(number: string, vr: string, value: Value, encoding: BufferEncoding): Buffer {
  let bytes = valueOf(vr, value, encoding);
  if (bytes.length % 2 === 1) bytes = Buffer.concat([bytes, Buffer.from(PADDED_WITH_ZERO.has(vr) ? "\0" : " ")]);
  const short = Buffer.alloc(2);
  if (!LONG.has(vr)) short.writeUInt16LE(bytes.length);
  const length = LONG.has(vr) ? Buffer.concat([Buffer.alloc(2), uint32(bytes.length)]) : short;
  return Buffer.concat([tagOf(number), Buffer.from(vr), length, bytes]);
}

const written = (elements: Elements, encoding: BufferEncoding): Buffer =>
  Buffer.concat(
    Object.keys(elements)
      .toSorted()
      .map((number) => {
        const [vr, value] = elements[number] as Elements[string];
        return elementOf(number, vr, value, encoding);
      }),
  );

const CT = "1.2.840.10008.5.1.4.1.1.2";
const MR = "1.2.840.10008.5.1.4.1.1.4";
const SR = "1.2.840.10008.5.1.4.1.1.88.11";
const CLASSES: Readonly<Record<string, string>> = { CT, MR, SR };

/** The UID of a study, of a series in it, or of an instance in that. */
const uidOf = (...numbers: readonly number[]): string => ["2.25.7000", ...numbers].join(".");

interface Patient {
  readonly name: string;
  readonly id: string;
  readonly birth?: string;
  readonly sex?: string;
  readonly latin?: boolean;
}
interface Study {
  readonly number: number;
  readonly patient: Patient;
  readonly date: string;
  readonly description: string;
  /** The modality of each series and how many instances it has. */
  readonly series: readonly (readonly [modality: string, instances: number])[];
  /** What the first instance of the study holds beside the rest. */
  readonly more?: Elements;
}

function fileOf(
  { number, patient, date, description, more = {} }: Study,
  modality: string,
  at: number,
  instance: number,
) {
  const elements: Elements = {
    "00080005": ["CS", patient.latin === true ? "ISO_IR 100" : "ISO_IR 192"],
    "00080016": ["UI", CLASSES[modality] as string],
    "00080018": ["UI", uidOf(number, at, instance)],
    "00080020": ["DA", date],
    "00080030": ["TM", "101530.250000"],
    "00080050": ["SH", `ACC${String(number).padStart(4, "0")}`],
    "00080060": ["CS", modality],
    "00080070": ["LO", "Made-up Maker"],
    "00080090": ["PN", "Referrer^Rosa"],
    "00081030": ["LO", description],
    "0008103E": ["LO", `Series ${at} of ${description}`],
    "00100010": ["PN", patient.name],
    "00100020": ["LO", patient.id],
    "00100021": ["LO", "LIBREDB"],
    "00100030": ["DA", patient.birth ?? ""],
    "00100040": ["CS", patient.sex ?? "O"],
    "0020000D": ["UI", uidOf(number)],
    "0020000E": ["UI", uidOf(number, at)],
    "00200010": ["SH", `S${number}`],
    "00200011": ["IS", String(at)],
    "00200013": ["IS", String(instance)],
    ...(modality === "SR"
      ? {}
      : ({
          "00200032": ["DS", ["-125.50", "6.30", "1.0e-3"]],
          "00280002": ["US", 1],
          "00280004": ["CS", "MONOCHROME2"],
          "00280010": ["US", 8],
          "00280011": ["US", 8],
          "00280030": ["DS", ["0.70", "0.70"]],
          "00280100": ["US", 16],
          "00280101": ["US", 12],
          "00280102": ["US", 11],
          "00280103": ["US", 0],
          "7FE00010": ["OW", new Uint8Array(128)],
        } satisfies Elements)),
    ...(at === 1 && instance === 1 ? more : {}),
  };
  const meta = written(
    {
      "00020001": ["OB", new Uint8Array([0, 1])],
      "00020002": ["UI", CLASSES[modality] as string],
      "00020003": ["UI", uidOf(number, at, instance)],
      "00020010": ["UI", "1.2.840.10008.1.2.1"],
      "00020012": ["UI", "2.25.999"],
    },
    "latin1",
  );
  return Buffer.concat([
    Buffer.alloc(128),
    Buffer.from("DICM"),
    elementOf("00020000", "UL", meta.length, "latin1"),
    meta,
    written(elements, patient.latin === true ? "latin1" : "utf8"),
  ]);
}

const TESTA: Patient = { name: "Testa^Anna^Maria^Dr^Jr", id: "MR-1", birth: "19630712", sex: "F" };
const THREE = [3, 3] as const;
const twice = (modality: string) => THREE.map((instances) => [modality, instances] as const);

/** The studies with something of their own. */
const SMALL: readonly Study[] = [
  {
    ...{ number: 1, patient: TESTA, date: "20260115", description: "CT head", series: twice("CT") },
    more: {
      "00081140": [
        "SQ",
        [
          {
            "00081150": ["UI", CT],
            "00081155": ["UI", "2.25.1"],
            "00081199": [
              "SQ",
              [{ "0040A170": ["SQ", [{ "00080100": ["SH", "121311"], "00080104": ["LO", "Localizer"] }]] }],
            ],
          },
          { "00081150": ["UI", MR], "00081155": ["UI", "2.25.2"] },
        ],
      ],
      "00090010": ["LO", "LIBREDB PRIVATE"],
      "00091001": ["LO", "a private text"],
      "00091003": ["OB", new Uint8Array(5_120).fill(7)],
      "00104000": ["LT", "line one\r\nline two\t<b>bold</b>"],
      "00189073": ["FD", [0.1, Infinity, 1e300]],
    },
  },
  {
    ...{ number: 2, date: "20260210", description: "Göğüs BT", series: twice("CT") },
    patient: { name: "Örnek^Ayşe", id: "MR-2", birth: "19800101", sex: "F" },
  },
  {
    ...{ number: 3, date: "20260311", description: "Schädel", series: twice("CT") },
    patient: { name: "Müller^Jörg", id: "MR-3", birth: "19550530", sex: "M", latin: true },
  },
  {
    ...{ number: 4, date: "20260412", description: "MR knee", series: twice("MR") },
    patient: { name: "Yamada^Tarou=山田^太郎=やまだ^たろう", id: "MR-4", birth: "19700315", sex: "M" },
  },
  {
    ...{ number: 5, date: "20260513", description: "CT and report" },
    patient: { name: "Testa^Bruno", id: "MR-5", sex: "M" },
    series: [
      ["CT", 1],
      ["SR", 1],
    ],
  },
  {
    ...{ number: 6, date: "", description: "Without a date", series: [["CT", 1]] },
    patient: { name: "testa^carla", id: "MR-6", birth: "19900909" },
  },
  {
    ...{ number: 7, date: "20260620", description: "With one of each", series: [["CT", 1]] },
    patient: { name: "Filter^Each", id: "MF-1", birth: "19700101" },
    more: {
      "00080021": ["DA", "20260621"],
      "00080080": ["LO", "Made-up Clinic"],
      "00081010": ["SH", "STATION1"],
      "00081040": ["LO", "Radiology"],
      "00081050": ["PN", "Performer^Paul"],
      "00180015": ["CS", "KNEE"],
      "00400244": ["DA", "20260620"],
      "00400245": ["TM", "083000"],
    },
  },
];
const BULK: readonly Study[] = Array.from({ length: 30 }, (_, at) => ({
  number: at + 10,
  patient: { name: `Bulk^Nr${at + 10}`, id: `MB-${at + 10}`, birth: "19700101" },
  date: `202607${String(at + 1).padStart(2, "0")}`,
  description: `Bulk study ${at + 10}`,
  series: [["CT", 1]],
}));
/** How many studies there are before the long one. */
export const STUDIES = SMALL.length + BULK.length;

/** The study of one series with `instances` of them. */
const LONG_STUDY = 200;
const long = (instances: number): Study => ({
  ...{ number: LONG_STUDY, date: "20260902", description: "A long series", series: [["CT", instances]] },
  patient: { name: "Many^Instances", id: "ML-1", birth: "19700101" },
});

const filesOf = (study: Study): Buffer[] =>
  study.series.flatMap(([modality, count], at) =>
    Array.from({ length: count }, (_, instance) => fileOf(study, modality, at + 1, instance + 1)),
  );

const BOUNDARY = "made-up-boundary";
/** The most files one request brings. */
const TOGETHER = 50;

async function send(archive: Archive, files: readonly Buffer[]): Promise<void> {
  const head = Buffer.from(`--${BOUNDARY}\r\nContent-Type: application/dicom\r\n\r\n`);
  for (let at = 0; at < files.length; at += TOGETHER) {
    const parts = files.slice(at, at + TOGETHER).flatMap((file) => [head, file, Buffer.from("\r\n")]);
    // oxlint-disable-next-line no-await-in-loop -- one request after another, so the archive is not flooded.
    const answer = await ask(archive, "/studies", {
      body: Buffer.concat([...parts, Buffer.from(`--${BOUNDARY}--\r\n`)]),
      type: `multipart/related; type="application/dicom"; boundary=${BOUNDARY}`,
    });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const text = await answer.text();
    if (answer.status !== 200) throw new Error(`a study was not stored: ${answer.status} ${text.slice(0, 500)}`);
  }
}

/** Fills a new archive, the small studies first and then a series of `instances`. */
export async function seed(archive: Archive, instances: number): Promise<void> {
  await send(archive, SMALL.flatMap(filesOf));
  await send(archive, BULK.flatMap(filesOf));
  await send(archive, filesOf(long(instances)));
}

/** Stores the study of a patient with two numbers and a - in the name, and with an & in its text, which the fixtures do not hold. */
export const storeTwoNumbers = (archive: Archive): Promise<void> =>
  send(
    archive,
    filesOf({
      ...{ number: 8, date: "20260805", description: "Head & neck", series: [["CT", 1]] },
      patient: { name: "Smith-Jones^Two", id: "MN-1" },
      more: { "00101002": ["SQ", [{ "00100020": ["LO", "MN-2"], "00100021": ["LO", "ELSEWHERE"] }]] },
    }),
  );

/** Stores one more study, which the witnesses of stack.ts have to show. */
export const storeOneMore = (archive: Archive): Promise<void> =>
  send(
    archive,
    filesOf({
      ...{ number: 900, date: "20261001", description: "Control", series: [["CT", 1]] },
      patient: { name: "Control^One", id: "MC-1" },
    }),
  );
