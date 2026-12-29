/**
 * The edit of an object's definition (`objects.edit`), by the role of its kind: a catalog function's is
 * `object-calls.ts`'s, and a view's is here, for a product whose model lets a view be edited.
 *
 * A view is replaced in place by the text the server printed with ` OR REPLACE` put into it. Measured on Presto 0.300
 * and 0.287: the text applied unchanged prints the same bytes again, and a refused replacement leaves the view as it
 * was. Three things a replacement could change without its reader seeing it are held:
 *
 * - whose rights the view runs with: the server takes the definer's where the text does not say, so a text that does
 *   not say it is not applied;
 * - which view is written: the text has to name the view it was opened from, by all three names;
 * - which tables an unqualified name reads: the server prints such a name as it was written, so the text is applied
 *   with no catalog and no schema of the connection, and the server refuses one it cannot resolve.
 */
import {
  applySourceBound,
  type CallContext,
  EDIT_CHARACTER_LIMIT,
  type EditAnswer,
  type EditApplyAnswer,
  type EditApplyRequest,
  type EditCurrentAnswer,
  type EditCurrentRequest,
  type EditPlanAnswer,
  type EditPlanRequest,
  type EditRefusalClass,
  type EditRequest,
  type EditRevision,
  type EditStep,
} from "@libredb/provider-sdk/calls";
import type { ComposedObjectModel } from "@libredb/provider-sdk/manifest";
import { mapTrinoError, toThrown, TrinoQueryError, TrinoRefusedBeforeSendError } from "./errors";
import {
  applyFailure,
  edit as editFunction,
  editedKind,
  findKind,
  messageOf,
  objectReader,
  oneLine,
  runObjectRows,
  type TrinoObjectReader,
} from "./object-calls";
import {
  objectRead,
  sha256Hex,
  TRINO_REPLACE_CLAUSE,
  trinoObjectSourceSql,
  trinoSourceStatementFor,
  trinoSpliceAt,
} from "./objects";
import type { TrinoSession } from "./provider";
import { refuseAct } from "./read-only";
import { TrinoTransportError } from "./transport";
import { NO_SECURITY_REASON, readViewHeader } from "./view-header";

const BASIS = "SHOW CREATE VIEW";

/** The view an edit is of: its address, and its text on the server, undefined where it is not there. */
interface ViewRead {
  readonly names: readonly string[];
  readonly language: string;
  readonly text: string | undefined;
}

async function readView(
  reader: TrinoObjectReader,
  model: ComposedObjectModel,
  request: EditRequest,
): Promise<ViewRead> {
  const spec = editedKind(model, request, reader.statements);
  const read = objectRead(model, spec, request.path, reader.statements);
  const statement = trinoSourceStatementFor(request.kind, reader.statements);
  const view = { names: [read.catalog, read.schema, read.name], language: spec.sourceLanguage };
  try {
    const rows = await runObjectRows(reader, trinoObjectSourceSql(statement, read.catalog, read.schema, read.name));
    const text = rows[0]?.[statement.column];
    return { ...view, text: typeof text === "string" && text !== "" ? text : undefined };
  } catch (error) {
    if (error instanceof TrinoTransportError && error.category === "unknown-object")
      return { ...view, text: undefined };
    throw error;
  }
}

/** Whether `names` are those of the view, which the server compares in lower case. */
function isSameView(names: readonly string[], view: ViewRead): boolean {
  return names.every((name, at) => name === view.names[at]?.toLowerCase());
}

async function planView(
  reader: TrinoObjectReader,
  model: ComposedObjectModel,
  request: EditPlanRequest,
): Promise<EditPlanAnswer> {
  const view = await readView(reader, model, request);
  const address = view.names.join(".");
  const current = view.text;
  if (current === undefined) throw new TrinoQueryError(`No ${reader.statements.productName} view named ${address}`);

  const refuse = (refusal: EditRefusalClass, sentence: string): EditPlanAnswer => ({
    built: false,
    // Nothing was sent, so nothing has been given a place.
    refusal: { refusal, sentence: oneLine(sentence), at: { within: "none" } },
  });

  if (current.length > EDIT_CHARACTER_LIMIT) {
    return refuse(
      "guard",
      `this definition is ${current.length.toLocaleString("en-US")} characters and the Source pane is ` +
        `bounded at ${EDIT_CHARACTER_LIMIT.toLocaleString("en-US")} characters, so the text you edited is a ` +
        "truncation of it and submitting it back would delete everything past the bound",
    );
  }
  if (readViewHeader(current, ["CREATE", "VIEW"])?.statesSecurity !== true) {
    return refuse("unsupported", NO_SECURITY_REASON);
  }
  if (request.text === current) {
    return refuse("definition", "this text is identical to the definition on the server");
  }
  const at = trinoSpliceAt(request.text);
  if (at === null) {
    const firstToken = request.text.trim().split(/\s/)[0];
    return refuse(
      "identity",
      `this text does not begin with CREATE, it begins with "${firstToken}", and LibreDB applies a ` +
        "definition by sending the CREATE statement the server itself printed with OR REPLACE spliced " +
        "into it. Run the statement you want in the SQL editor instead",
    );
  }
  const header = readViewHeader(request.text, ["CREATE", "VIEW"]);
  if (header === null) {
    return refuse(
      "identity",
      `this text does not begin with CREATE VIEW ${address}, whose rights it runs with, and AS, as the server ` +
        "printed it. LibreDB adds the OR REPLACE itself. Run the statement you want in the SQL editor instead",
    );
  }
  if (!isSameView(header.names, view)) {
    return refuse(
      "identity",
      `this text names ${header.names.join(".")} and the view being edited is ${address}, so applying it would ` +
        "write another view and leave this one as it is. Run your own CREATE OR REPLACE VIEW in the SQL editor instead",
    );
  }
  if (!header.statesSecurity) {
    return refuse(
      "identity",
      "this text does not say whose rights the view runs with, and without the clause the server would take the " +
        "definer's. Write SECURITY DEFINER or SECURITY INVOKER before AS",
    );
  }

  const step: EditStep = {
    text: `${request.text.slice(0, at)}${TRINO_REPLACE_CLAUSE}${request.text.slice(at)}`,
    language: view.language,
    segments: [
      { from: "user", start: 0, end: at },
      { from: "provider", text: TRINO_REPLACE_CLAUSE },
      { from: "user", start: at, end: request.text.length },
    ],
  };
  return {
    built: true,
    strategy: "replace-in-place-statement",
    unit: { medium: "statement", steps: [step] },
    session: [],
    // The server states no revision of a view, so the apply reads the text again and compares it.
    revision: { check: "compared", token: await sha256Hex(current), basis: BASIS, scope: "server" },
    consequences: [],
    preimage: { text: current, language: view.language },
  };
}

async function currentView(
  reader: TrinoObjectReader,
  model: ComposedObjectModel,
  request: EditCurrentRequest,
): Promise<EditCurrentAnswer> {
  const { text, language } = await readView(reader, model, request);
  const bounded = applySourceBound(text ?? "", EDIT_CHARACTER_LIMIT);
  return {
    current: {
      text: bounded.text,
      language,
      ...(bounded.truncated === undefined ? {} : { truncated: bounded.truncated }),
    },
  };
}

/** The revision of the view after the write. A read that fails takes nothing back, so it is told as no revision. */
async function revisionAfter(
  reader: TrinoObjectReader,
  model: ComposedObjectModel,
  request: EditApplyRequest,
): Promise<EditRevision> {
  try {
    const { text } = await readView(reader, model, request);
    return { check: "compared", token: await sha256Hex(text ?? ""), basis: BASIS, scope: "server" };
  } catch (error) {
    const reason = `The view was replaced, and its text could not be read again: ${messageOf(error)}`;
    return { check: "unavailable", reason: oneLine(reason) };
  }
}

/** Reads the view again, refuses one that moved since the plan, then sends the plan's statement as it was planned. */
async function applyView(
  reader: TrinoObjectReader,
  model: ComposedObjectModel,
  request: EditApplyRequest,
): Promise<EditApplyAnswer> {
  const name = reader.statements.productName;
  if (request.unit.medium !== "statement") {
    throw new TrinoQueryError(`A ${name} object edit plan carries a statement unit, received a command`);
  }
  const [step] = request.unit.steps;
  const view = await readView(reader, model, request);
  const header = readViewHeader(step.text, ["CREATE", ...TRINO_REPLACE_CLAUSE.trim().split(" "), "VIEW"]);
  if (header === null || !header.statesSecurity || !isSameView(header.names, view)) {
    throw new TrinoQueryError(`This edit plan does not replace the ${name} view ${view.names.join(".")}`);
  }
  const current = view.text ?? "";
  const token = request.revision.check === "unavailable" ? undefined : request.revision.token;
  if (token === undefined || (await sha256Hex(current)) !== token) {
    return { outcome: "conflict", conflict: "object-changed", current: { text: current, language: step.language } };
  }
  try {
    await reader.transport.query(step.text, { signal: reader.signal, unpinned: true });
  } catch (error) {
    return applyFailure(step, error);
  }
  return { outcome: "applied", revision: await revisionAfter(reader, model, request) };
}

/**
 * One edit call on the session, by the request's action, against the session's product's model. On a read-only
 * connection the text that is there is still read, and a plan and an apply are refused before anything is sent.
 */
export async function edit(session: TrinoSession, request: EditRequest, ctx: CallContext): Promise<EditAnswer> {
  const { model } = session.product;
  try {
    if (session.readOnly !== undefined && request.action !== "current") {
      throw new TrinoRefusedBeforeSendError(`${refuseAct("edit")} ${session.readOnly}`);
    }
    if (findKind(model, request.kind)?.role !== "relation") return await editFunction(session, request, ctx);
    const reader = objectReader(session, ctx);
    switch (request.action) {
      case "plan":
        return await planView(reader, model, request);
      case "current":
        return await currentView(reader, model, request);
      case "apply":
        return await applyView(reader, model, request);
    }
  } catch (error) {
    throw toThrown(mapTrinoError(error));
  }
}
