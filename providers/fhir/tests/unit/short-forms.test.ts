/** The one-line form of a usual type, and that an element with anything more keeps its JSON. */
import { expect, test } from "bun:test";
import { parseWritten } from "../../src/answer";
import { shortForm } from "../../src/short-forms";

const PULSE = '{"system":"http://loinc.org","code":"8867-4","display":"Heart rate"}';
const shown = (json: string) => shortForm(parseWritten(json));

const FORMS: readonly (readonly [string, string])[] = [
  [PULSE, "http://loinc.org|8867-4 Heart rate"],
  ['{"code":"final"}', "final"],
  ['{"display":"A bed"}', "A bed"],
  [`{"text":"Pulse","coding":[${PULSE}]}`, "Pulse (http://loinc.org|8867-4 Heart rate)"],
  [`{"coding":[${PULSE},{"code":"x"}]}`, "http://loinc.org|8867-4 Heart rate; x"],
  ['{"text":"Pulse"}', "Pulse"],
  ['{"reference":"Patient/p1","display":"Anna Testa"}', "Patient/p1 (Anna Testa)"],
  ['{"reference":"Patient/p1"}', "Patient/p1"],
  [
    '{"value":6.30,"comparator":"<","unit":"mmol/L","system":"http://unitsofmeasure.org","code":"mmol/L"}',
    "< 6.30 mmol/L (http://unitsofmeasure.org|mmol/L)",
  ],
  ['{"value":72}', "72"],
  ['{"value":12345678.1234567890,"unit":"g"}', "12345678.1234567890 g"],
  ['{"start":"2026-12-01","end":"2026-12-10"}', "2026-12-01 to 2026-12-10"],
  ['{"start":"2026-12-01"}', "from 2026-12-01"],
  ['{"end":"2026"}', "until 2026"],
  ['{"system":"http://example.test/mrn","value":"1","use":"official"}', "http://example.test/mrn|1 (official)"],
  ['[{"system":"phone","value":"+49 30 1"},{"value":"a@b.test"}]', "phone|+49 30 1; a@b.test"],
  ['[{"family":"Testa","given":["Anna","Maria"],"use":"official"}]', "Anna Maria Testa (official)"],
  ['{"prefix":["Dr."],"given":["Anna"],"family":"Testa","suffix":["MD"]}', "Dr. Anna Testa MD"],
];

test.each(FORMS)("%s is %s", (json, text) => {
  expect(shown(json)).toBe(text);
});

test.each(FORMS)("%s with a further member has no short form", (json) => {
  const more = '"extension":[{"url":"http://example.test/x"}]';
  const wider = json.startsWith("[") ? json.replace(/\}\]$/, `,${more}}]`) : json.replace(/\}$/, `,${more}}`);
  expect(shown(wider)).toBeUndefined();
});

test.each([
  "{}",
  "[]",
  "null",
  '"text"',
  "5",
  "6.30",
  '["a"]',
  `[${PULSE},"a"]`,
  '{"system":"http://loinc.org"}',
  '{"system":"http://loinc.org","display":"no code"}',
  '{"value":5,"system":"http://unitsofmeasure.org"}',
  '{"text":"a","coding":[]}',
  '{"text":"a","coding":[{"code":5}]}',
  '{"code":5}',
  '{"code":""}',
  '{"reference":"a","display":null}',
  '{"family":"Testa","given":"Anna"}',
  '{"family":"Testa","given":[null]}',
  '{"use":"official"}',
  '{"prefix":["Dr."]}',
  '{"start":5}',
])("%s keeps its JSON", (json) => {
  expect(shown(json)).toBeUndefined();
});
