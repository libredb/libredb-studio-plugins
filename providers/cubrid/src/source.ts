/**
 * The statement that makes an object: the server's own for a table, the stored text of a routine, and for the others
 * one that is written here from what the catalog holds.
 */
import { type ObjectSourceDocument, type ObjectSourcePart, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { literal, numberAt, qualified, textAt, textOrNull } from "./catalog-text";
import { CubridError } from "./errors";
import { hasColumn, missing, objectOf } from "./objects";
import { queryRows, type Reading, type Row } from "./result";
import { CODE } from "./server-failure";

/** An object of a kind, and what a statement calls it. */
interface Named {
  readonly path: readonly string[];
  readonly owner: string;
  readonly name: string;
}

interface Text {
  readonly text: string;
  /** Whether the server stores the text, writes it, or this package does. */
  readonly origin: "stored" | "regenerated" | "rendered";
}

type Definition = Text | { readonly unavailable: string };

const NOT_ALLOWED = "This user may not read the definition.";
const commentOf = (comment: string | null): string => (comment ? ` COMMENT ${literal(comment)}` : "");

async function onlyRow(reading: Reading, statement: string, { path }: Named): Promise<Row> {
  const [row] = await queryRows(reading, statement);
  if (row === undefined) throw missing(path);
  return row;
}

async function tableText(reading: Reading, named: Named): Promise<Definition> {
  const row = await onlyRow(reading, `SHOW CREATE TABLE ${qualified([named.owner, named.name])}`, named);
  return { text: textAt(row, 1), origin: "regenerated" };
}

async function viewText(reading: Reading, named: Named): Promise<Definition> {
  const { owner, name } = named;
  const [definition, comment] = await onlyRow(
    reading,
    `SELECT vclass_def, comment FROM db_vclass WHERE owner_name = ${literal(owner)} AND vclass_name = ${literal(name)}`,
    named,
  );
  if (typeof definition !== "string") return { unavailable: NOT_ALLOWED };
  const columns = await queryRows(
    reading,
    `SELECT attr_name FROM db_attribute WHERE owner_name = ${literal(owner)} AND class_name = ${literal(name)} AND attr_type = 'INSTANCE' ORDER BY def_order`,
  );
  const names = columns.map((row) => qualified([textAt(row, 0)])).join(", ");
  const text = `CREATE OR REPLACE VIEW ${qualified([owner, name])} (${names}) AS\n${definition}`;
  return { text: `${text}${commentOf(comment as string | null)}`, origin: "rendered" };
}

/** The type a routine's catalog names, or none for a procedure. */
const MODES: Readonly<Record<string, string>> = Object.freeze({ OUT: "OUT ", INOUT: "INOUT " });

async function routineText(reading: Reading, named: Named): Promise<Definition> {
  const { owner, name } = named;
  const isStored = await hasColumn(reading, "db_stored_procedure", "code");
  const own = isStored ? " AND pkg_name IS NULL" : "";
  const row = await onlyRow(
    reading,
    `SELECT sp_type, return_type, lang, target, comment, ${isStored ? "code" : "NULL"} FROM db_stored_procedure WHERE owner = ${literal(owner)} AND sp_name = ${literal(name)}${own}`,
    named,
  );
  const [code, target] = [textOrNull(row, 5), textOrNull(row, 3)];
  if (code !== null) return { text: code, origin: "stored" };
  if (target === null) return { unavailable: NOT_ALLOWED };
  // The older server has one routine of a name, and takes no owner in front of it.
  const called = qualified(isStored ? [owner, name] : [name]);
  const ofOwner = isStored ? ` AND owner_name = ${literal(owner)}${own}` : "";
  const parameters = await queryRows(
    reading,
    `SELECT arg_name, data_type, mode FROM db_stored_procedure_args WHERE sp_name = ${literal(name)}${ofOwner} ORDER BY index_of`,
  );
  const list = parameters.map(
    (each) => `${qualified([textAt(each, 0)])} ${MODES[textAt(each, 2)] ?? ""}${textAt(each, 1)}`,
  );
  const type = textAt(row, 0);
  const returns = type === "FUNCTION" ? ` RETURN ${textAt(row, 1)}` : "";
  const text = `CREATE OR REPLACE ${type} ${called}(${list.join(", ")})${returns}\nAS LANGUAGE ${textAt(row, 2)} NAME ${literal(target)}`;
  return { text: `${text}${commentOf(textOrNull(row, 4))}`, origin: "rendered" };
}

async function serialText(reading: Reading, named: Named): Promise<Definition> {
  const { owner, name } = named;
  const row = await onlyRow(
    reading,
    `SELECT current_val, increment_val, max_val, min_val, cyclic, cached_num, comment FROM db_serial WHERE owner.name = ${literal(owner)} AND name = ${literal(name)}`,
    named,
  );
  const [present, step, most, least] = [0, 1, 2, 3].map((at) => textAt(row, at));
  const cached = numberAt(row, 5);
  const text = [
    "-- START WITH is the serial's present value.",
    `CREATE SERIAL ${qualified([owner, name])}`,
    `START WITH ${present}`,
    `INCREMENT BY ${step}`,
    `MINVALUE ${least}`,
    `MAXVALUE ${most}`,
    numberAt(row, 4) === 0 ? "NOCYCLE" : "CYCLE",
    cached > 0 ? `CACHE ${cached}` : "NOCACHE",
  ];
  return { text: `${text.join("\n")}${commentOf(textOrNull(row, 6))}`, origin: "rendered" };
}

async function synonymText(reading: Reading, named: Named): Promise<Definition> {
  const { owner, name } = named;
  const row = await onlyRow(
    reading,
    `SELECT target_owner_name, target_name, comment FROM db_synonym WHERE synonym_owner_name = ${literal(owner)} AND synonym_name = ${literal(name)}`,
    named,
  );
  const target = qualified([textAt(row, 0), textAt(row, 1)]);
  const text = `CREATE OR REPLACE SYNONYM ${qualified([owner, name])} FOR ${target}`;
  return { text: `${text}${commentOf(textOrNull(row, 2))}`, origin: "rendered" };
}

/** What the numbers of the server's catalog stand for in a trigger. */
const EVENTS = [
  "UPDATE",
  "STATEMENT UPDATE",
  "DELETE",
  "STATEMENT DELETE",
  "INSERT",
  "STATEMENT INSERT",
  "ALTER",
  "DROP",
  "COMMIT",
  "ROLLBACK",
];
const TIMES: Readonly<Record<number, string>> = Object.freeze({ 1: "BEFORE", 2: "AFTER", 3: "DEFERRED" });
const ACTIONS: Readonly<Record<number, (text: string) => string>> = Object.freeze({
  1: (text) => text,
  2: () => "REJECT",
  3: () => "INVALIDATE TRANSACTION",
  4: (text) => `PRINT ${literal(text)}`,
});

async function triggerText(reading: Reading, named: Named): Promise<Definition> {
  const { owner, name } = named;
  const target = await onlyRow(
    reading,
    `SELECT target_owner_name, target_class_name, target_attr_name, comment FROM db_trig WHERE owner_name = ${literal(owner)} AND trigger_name = ${literal(name)}`,
    named,
  );
  let row: Row;
  try {
    row = await onlyRow(
      reading,
      `SELECT status, priority, event, condition_time, condition, action_time, action_type, action_definition FROM db_trigger WHERE owner.name = ${literal(owner)} AND name = ${literal(name)}`,
      named,
    );
  } catch (error) {
    if (error instanceof CubridError && error.kind === "permission") {
      return { unavailable: "CUBRID shows a trigger's body to members of DBA only." };
    }
    throw error;
  }
  const [status, priority, event, conditionTime, , actionTime, action] = row.map(Number);
  const condition = textOrNull(row, 4);
  const [write, what] = [ACTIONS[action as number], EVENTS[event as number]];
  const time = TIMES[(condition === null ? actionTime : conditionTime) as number];
  if (write === undefined || what === undefined || time === undefined) {
    return { unavailable: "This trigger has a form this provider does not know." };
  }
  const [toOwner, table, column] = [textOrNull(target, 0), textOrNull(target, 1), textOrNull(target, 2)];
  const on =
    toOwner === null || table === null
      ? ""
      : ` ON ${qualified([toOwner, table])}${column === null ? "" : `(${qualified([column])})`}`;
  const later = condition !== null && actionTime !== conditionTime ? `${TIMES[actionTime as number] ?? ""} ` : "";
  const text = [
    `CREATE TRIGGER ${qualified([owner, name])}`,
    ...(status === 2 ? [] : ["STATUS INACTIVE"]),
    ...(priority === 0 ? [] : [`PRIORITY ${priority}`]),
    `${time} ${what}${on}`,
    ...(condition === null ? [] : [`IF ${condition}`]),
    `EXECUTE ${later}${write(textOrNull(row, 7) ?? "")}`,
  ];
  return { text: `${text.join("\n")}${commentOf(textOrNull(target, 3))}`, origin: "rendered" };
}

const READERS: Readonly<Record<string, (reading: Reading, named: Named) => Promise<Definition>>> = Object.freeze({
  table: tableText,
  view: viewText,
  procedure: routineText,
  function: routineText,
  serial: serialText,
  synonym: synonymText,
  trigger: triggerText,
});

export async function readSource(
  reading: Reading,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const [owner, name] = objectOf(path, kind);
  const read = Object.hasOwn(READERS, kind) ? READERS[kind] : undefined;
  if (read === undefined) throw new CubridError("query", "CUBRID has no objects of this kind.");
  return { path, kind, parts: [partOf(await definitionOf(read, reading, { path, owner, name }))] };
}

async function definitionOf(
  read: (reading: Reading, named: Named) => Promise<Definition>,
  reading: Reading,
  named: Named,
): Promise<Definition> {
  try {
    return await read(reading, named);
  } catch (error) {
    if (!(error instanceof CubridError)) throw error;
    if (error.kind === "permission") return { unavailable: NOT_ALLOWED };
    if (error.facts.engineCode === String(CODE.syntax) && error.message.includes("Unknown class")) {
      throw missing(named.path);
    }
    throw error;
  }
}

function partOf(definition: Definition): ObjectSourcePart {
  const part = { id: "ddl", label: "DDL" };
  if ("unavailable" in definition) return { ...part, ...definition };
  const { text, origin } = definition;
  const cut = text.length > SOURCE_CHARACTER_LIMIT;
  const reason = `The statement is longer than ${SOURCE_CHARACTER_LIMIT} characters.`;
  return {
    ...part,
    text: cut ? text.slice(0, SOURCE_CHARACTER_LIMIT) : text,
    language: "sql",
    form: "complete",
    origin,
    ...(cut ? { truncated: { limit: SOURCE_CHARACTER_LIMIT, reason } } : {}),
  };
}
