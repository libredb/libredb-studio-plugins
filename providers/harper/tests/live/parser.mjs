// Runs inside the server's container: reads one statement a line, as JSON, and answers what the SQL parser the server
// itself installed reads in it, as `Parsed` of helpers/corpus.ts says, or null where it reads none.
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const alasql = createRequire("/opt/harper/node_modules/harper/package.json")("alasql");
const { yy } = alasql;
/** The parts of a statement the package sends, by the parser's own names. Any other is told as a form. */
const PLAIN = new Set(
  "Statements Select Insert Update Delete Column Table SetColumn Join Expression Op UniOp NumValue StringValue AggrValue FuncValue".split(
    " ",
  ),
);
const NAMES = new Map(Object.entries(yy).map(([name, of]) => [of, name]));

function formOf(node) {
  if (Array.isArray(node) || node.constructor === Object) return undefined;
  const name = NAMES.get(node.constructor) ?? "unknown";
  return PLAIN.has(name) ? undefined : name;
}

function walk(node, see, seen = new Set()) {
  if (node === null || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  see(node);
  for (const value of Object.values(node)) walk(value, see, seen);
}

function parsed(text) {
  let tree;
  try {
    tree = alasql.parse(text);
  } catch {
    return null;
  }
  const [statement] = tree.statements;
  const kinds = { select: yy.Select, insert: yy.Insert, update: yy.Update, delete: yy.Delete };
  const forms = new Set();
  const functions = new Set();
  const values = new Set();
  let selects = 0;
  walk(tree, (node) => {
    if (node instanceof yy.Select) selects += 1;
    const form = formOf(node);
    if (form !== undefined) forms.add(form);
    if (node.newid) forms.add("new");
    if (node.columnid === "_") forms.add("row");
    if (node.union || node.unionall || node.except || node.intersect) forms.add("union");
    if (node instanceof yy.Select && (node.into || node.intofnid)) forms.add("into");
    for (const value of Object.values(node)) if (/^(?:string|number)$/.test(typeof value)) values.add(String(value));
    if (typeof node.funcid === "string") functions.add(node.funcid);
  });
  const isSelect = statement instanceof yy.Select;
  const from = isSelect ? (statement.from ?? []) : [];
  const joined = isSelect ? (statement.joins ?? []).map((join) => join.table ?? join) : [];
  const sources = [...from, ...joined];
  return {
    statements: tree.statements.filter(Boolean).length,
    selects,
    kind: Object.entries(kinds).find(([, of]) => statement instanceof of)?.[0] ?? "other",
    tables: sources.filter((each) => each instanceof yy.Table).map((each) => `${each.databaseid}.${each.tableid}`),
    others: sources.filter((each) => !(each instanceof yy.Table)).map((each) => String(each?.constructor?.name)),
    functions: [...functions],
    forms: [...forms],
    where: Boolean(statement?.where),
    values: [...values],
  };
}

for await (const line of createInterface({ input: process.stdin })) {
  process.stdout.write(`${JSON.stringify(parsed(JSON.parse(line)))}\n`);
}
