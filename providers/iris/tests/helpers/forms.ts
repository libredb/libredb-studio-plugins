/**
 * How the API writes a stored value: in the server's inner form for a statement as typed, and as text for the forms of
 * the package's second read. A stored value is null or a text: a numeral, `1` or `0` for a BIT, a date and a time in
 * their usual form, and for a binary type one character for each byte.
 */
export type Stored = string | null;

/** What a stored value of an enumeration is shown as, where the server is asked for that. */
export type Shown = Readonly<Record<string, string>>;

const familyOf = (type: string): string => /^\w*/.exec(type)?.[0] ?? "";
const NUMBERS = new Set(["BIGINT", "INTEGER", "SMALLINT", "TINYINT", "NUMERIC", "DOUBLE"]);
const EPOCH_DAYS = Date.UTC(1840, 11, 31) / 86_400_000;

const json = (text: string): string => JSON.stringify(text);

/** A text as the API writes it: one that is empty has a character of code 0, and one that reads as JSON is sent as it. */
function textCell(text: string): string {
  if (text === "") return json("\0");
  if (/^[[{]/.test(text)) {
    try {
      // The numerals stay as they are written, and the spaces between the parts are lost.
      // Of a name that stands in it twice both members stay, which no answer shown rests on.
      JSON.parse(text);
      return text.replace(/("(?:[^"\\]|\\.)*")|\s+/g, "$1");
    } catch {
      return json(text);
    }
  }
  return json(text);
}

function seconds(time: string): number {
  const [hours = 0, minutes = 0, rest = 0] = time.split(":").map(Number);
  return hours * 3_600 + minutes * 60 + rest;
}

function stamp(text: string): string {
  const [day = "", time = "", fraction = ""] = text.split(/[ .]/);
  const micros = BigInt(Date.parse(`${day}T${time}Z`)) * BigInt(1_000) + BigInt(fraction.padEnd(6, "0") || "0");
  const offset = micros < BigInt(0) ? BigInt("-6917529027641081856") : BigInt("1152921504606846976");
  return String(micros + offset);
}

/** The cell of a statement as typed. */
export function firstForm(type: string, value: Stored): string {
  const family = familyOf(type);
  if (family === "VECTOR") throw new Error("<VECTOR>fictional+1^x");
  if (NUMBERS.has(family)) {
    if (value !== null && /^(?:NAN|-?INF)$/.test(value)) throw new Error("<ILLEGAL VALUE>fictional+1^x");
    // Of a DOUBLE, a zero has a fraction and a null number has none.
    return family === "DOUBLE" && value === "0" ? "0.0" : (value ?? "0");
  }
  if (family === "BIT") return value === "1" ? "true" : "false";
  if (value === null) return json("");
  switch (family) {
    case "DATE":
      return json(String(Date.parse(value) / 86_400_000 - EPOCH_DAYS));
    case "TIME":
      return json(String(Math.round(seconds(value) * 1_000_000) / 1_000_000));
    case "TIMESTAMP":
      return json(stamp(value));
    case "LONGVARCHAR":
    case "LONGVARBINARY":
      return json(`\u0001${value.length}\u0001stream`);
    default:
      return textCell(value);
  }
}

/** A time as text, with as many digits of a second as its column holds, which here are three. */
const asDeclared = (time: string): string => {
  const [whole = "", fraction = ""] = time.split(".");
  return `${whole}.${fraction.padEnd(3, "0")}`;
};

/** The cell of one form of the second read, by the expression that asks for it. */
export function secondForm(expression: string, shown: Shown = {}): (type: string, value: Stored) => string {
  return (type, stored) => {
    if (stored === null) return json("");
    const value = expression.includes("%ODBCOUT") ? (shown[stored] ?? stored) : stored;
    const cut = expression.includes("SUBSTRING") ? value.slice(0, 65_536) : value;
    const inner = cut === "" ? "\0" : cut;
    if (familyOf(type) === "TIME") return json(asDeclared(value));
    // Only this function writes a vector out: joined to a text, it is an inner form of the server's.
    if (familyOf(type) === "VECTOR" && !expression.includes("%ODBCOUT")) return json("\u0002(inner form)");
    if (expression.startsWith("CHAR(2) || ")) return json(`\u0002${cut}`);
    if (/^c\d+ \|\| ''$/.test(expression))
      return json(NUMBERS.has(familyOf(type)) ? cut.replace(/^(-?)0\./, "$1.") : cut);
    return json(inner);
  };
}
