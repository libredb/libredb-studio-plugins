/**
 * The host's reading of what a console execute, cancel and end of scope, an object tree call, an object source call, a
 * monitoring call, a health call and a maintenance call answered.
 *
 * The host passes an execute answer's result list, its first result's columns with each column's vector shape, its row
 * count, its execution time and its warnings on to the caller, so it reads each of them once, here, before it pumps a
 * row: a member that is missing where the SDK requires it, behind an accessor, or not of the SDK's type there is
 * refused by name as `execute-answer-unreadable`, never read as any value. The answer's other members are not read
 * here: the pump reads the first result's rows, the host walks its JSON texts after them, a statement sent inside a
 * transaction has its session state read by `checkTransactionStatement`, and every other result is closed unread.
 *
 * The host passes a tree answer on to the caller whole, by reference, so `checkTreeAnswer` reads all of it once, here,
 * against the form its request's action answers: every record and every list closed over the members the SDK's object
 * tree types state, a key outside them refused by name, and a value of another type, more details than the request's
 * limit or `needsConfiguration` with a `parent` or beside a container refused at its pointer as `tree-answer-unreadable`.
 * Each record's form is declared against its SDK type, one entry per member, so a member added to a tree type fails
 * typecheck here until its form names it, as the frame reader's shapes do.
 *
 * The host passes a source answer on whole too, so `checkSourceAnswer` reads it once, here, against the SDK's closed
 * source document: the request's own path and kind, one to `SOURCE_PART_LIMIT` parts, each one of its three forms, told
 * apart by an own `unavailable`, every text and sentence filled, every sentence at most `SOURCE_CHARACTER_LIMIT` long,
 * and no part id twice, each refused at its pointer as `source-answer-unreadable`. A text past the character bound is
 * not refused: the host cuts it (`boundSourceAnswer`).
 *
 * The host passes a monitoring panel, pool statistics, health, maintenance run and maintenance preview answer on to the
 * caller whole, by reference, too, so each is read all at once, here, by its own check against the SDK's type closed,
 * the same way as a tree answer: `checkPanelAnswer` against its request's panel's form, a record of that panel alone,
 * its slow queries and sessions at most the request's `limit` long, `checkPoolStatsAnswer`, `checkHealthAnswer`,
 * `checkMaintenanceRunAnswer`, whose rows need their fields, each row's keys among them and each value in the value
 * codec's domain, and `checkMaintenancePreviewAnswer`, each refusing as its own rule. Every count is a non-negative safe
 * integer, every time, ratio and rate a finite non-negative number, an overview metric's number any finite one, and
 * every date a valid `Date`.
 *
 * The host passes a key scan page on to the caller whole too, so `checkKeyScanAnswer` reads it once, here, against its
 * request and the engine's key scan shape: a closed record of the SDK's `KeyScanAnswer`, its keys distinct, filled,
 * well-formed and under the request's count and pattern, its cursor in the shape's spelling, its descriptors short
 * words of answered keys, its total the shape's, and the page's text at most `PAGE_MAX_BYTES`, each refused at its
 * pointer as `key-scan-answer-unreadable`; a refusal inside `types` points at the record, never at a key, since a key
 * is the engine's data.
 *
 * The host passes an object content answer on in its own copy, so `checkContentAnswer` reads it once, here, against the
 * form of its request's action: a stat's size and texts within their bounds or the sentence for bytes the package does
 * not hand over, and a range of exactly as many bytes as the request's length and the object's size make it or the word
 * that the revision can no longer be read, each refused at its pointer as `content-answer-unreadable`.
 *
 * The host passes an object upload answer on in its own copy too, so `checkUploadAnswer` reads it once, here, against
 * the form of its request's action, an upload that is done stating exactly the size its request put, each refused at its
 * pointer by the rule of the action: `upload-write-answer-unreadable` of a whole and a finish,
 * `upload-begin-answer-unreadable` of a begin and `upload-answer-unreadable` of the others.
 *
 * The host passes an agent reading's answer on to the run whole, by reference, so `checkAgentReadingAnswer` reads it
 * once, here, against its closed forms for the reading and its request: rows of one cell for each column, each in the
 * value codec's domain, a refusal by one of the reading's declared codes, or `over-ceiling`, which rows past the
 * request's `maxRows` read as too, before any of them is read. A declared refusal is answered as the check's own frozen
 * record with the reading's row for its code (`DeclaredAgentReadingAnswer`), never as the package's object.
 *
 * The host passes what a result source says as it closes on beside the execute answer it completes, so
 * `checkSourceEnd` reads it once, here, as a closed record, for the pump, each refused as `close-answer-unreadable`.
 *
 * The host passes a cancel's `cancelled` and an end of scope's `openTransaction` on to the caller, so
 * `checkCancelAnswer` and `checkEndScopeAnswer` read each answer once, here, as a closed record of that one member, a
 * boolean and one of `none` and `rolled-back`, each refusing as its own rule, so a malformed outcome is never read as
 * a cancel that did not happen or as no open transaction.
 *
 * Every check reads every member once, with one set of readers. Each list's length is read once, from its own data
 * descriptor, and a length that is no count, or a list longer than its bound, `ANSWER_LIST_MAX` for its member or a
 * `describeMany` or slow queries or active sessions panel request's `limit`, is refused at the list before any item is
 * read; a list's first hole is refused at
 * its index and ends the list's reading, so a sparse list of any length is read in as many steps as it holds items
 * before its first hole. A reading that throws, a revoked Proxy or a trap that throws, is refused at the pointer being
 * read, so no check ever throws.
 *
 * Each check answers an `AnswerCheck`: the answer itself, by reference, typed as the form it was read as, where it
 * refuses nothing, and its refusals alone otherwise, so a caller past the check reads the answer typed with no cast of
 * its own. An agent reading's `over-ceiling` for rows past the request's `maxRows`, and its declared refusal with the
 * reading's row, are the check's own frozen records instead, and so is every object content answer and
 * every object upload answer.
 *
 * Each reader reads the answer by its own property descriptors: a getter is never called but refused, an inherited
 * property is never read, and no refusal carries a value of the answer. Two values are read as their own reader reads
 * them: a maintenance run row's cell, by the value codec, which reads a nested record's members as it writes them, and
 * the iterator of a result's JSON texts, as a walk asks for it. An optional member present as an own data property
 * whose value is `undefined` reads as absent, in every answer, since the SDK's optional types admit it, and so does a
 * member of another arm of a union in a tree or a source answer; a required member present so is missing.
 */
import { bytesLength, isBytes, isPlainRecord, type OwnRead, pointerTo, readOwn, valueOf } from "./records";
import type { ComposedAgentCuratedReading } from "../manifest/compose";
import type { AgentReadingRefusal, KeyScanShape } from "../manifest/manifest-types.generated";
import type { SessionState } from "../errors";
import type { CallRefusal } from "./refusals";
import { CONTENT_TEXT_MAX, contentRangeBytes, contentRequestFaults, isContentText } from "./object-content";
import { isUploadText, UPLOAD_NOTICES_MAX, UPLOAD_TEXT_MAX, uploadBytesLength } from "./object-upload";
import { PAGE_MAX_BYTES, utf8Length } from "./results";
import { SOURCE_CHARACTER_LIMIT, SOURCE_PART_LIMIT } from "./source";
import { STATEMENT_SENDER_MAX } from "../sql/statement-sender";
import { encodeValue } from "../values/codec";
import type {
  ActiveSession,
  ActiveSessionDetails,
  AgentReadingAnswer,
  AgentReadingRequest,
  CancelAnswer,
  Column,
  ColumnSchema,
  Container,
  ContentAnswerOf,
  ContentChanged,
  ContentRange,
  ContentReadRequest,
  ContentRequest,
  ContentStated,
  ContentUnavailable,
  DatabaseOverview,
  DeclaredAgentReadingAnswer,
  EndScopeAnswer,
  ExecuteAnswer,
  DatabaseObject,
  ExclusionConstraintSchema,
  ForeignKeySchema,
  HealthInfo,
  IndexSchema,
  IndexStats,
  KeyScanAnswer,
  KeyScanRequest,
  KindCount,
  MaintenanceFact,
  MaintenancePreview,
  MaintenanceRunAnswer,
  MonitoringPanelAnswer,
  MonitoringPanelRequest,
  ObjectDetail,
  ObjectDetailBatch,
  ObjectPartEdit,
  ObjectReadRange,
  ObjectSourceDocument,
  ObjectSourcePart,
  OverviewMetric,
  OverviewMetricStatus,
  OverviewMetricUnit,
  PerformanceMetrics,
  PoolStats,
  QueryStat,
  SessionActivity,
  SlowQuery,
  SlowQueryStats,
  SourceEnd,
  SourceRequest,
  StatementSender,
  StatementTag,
  StorageStats,
  TableStats,
  TreeContainersAnswer,
  TreeCountAnswer,
  TreeDescribeAnswer,
  TreeListAnswer,
  TreeAnswerOf,
  TreeRequest,
  UploadAborted,
  UploadAction,
  UploadAnswerOf,
  UploadBegun,
  UploadChanged,
  UploadDone,
  UploadLooked,
  UploadPartAnswer,
  UploadRefused,
  UploadRequest,
  UploadThere,
  UploadUnconfirmed,
  VectorColumnShape,
} from "./types";

/**
 * What a check answers of an answer: the answer itself, by reference, typed as the form the check read it as, where it
 * refuses nothing, and only its refusals, never the answer, where it refuses any.
 */
export type AnswerCheck<Answer> =
  | { readonly kind: "read"; readonly answer: Answer }
  | { readonly kind: "refused"; readonly refusals: readonly CallRefusal[] };

/**
 * The check of `answer` that found `refusals`: refused where there are any, and otherwise the answer read as `Answer`,
 * the form the refusals' reader held it to, which is what makes the type true; no other function in the SDK types an
 * answer by its check.
 */
function checked<Answer>(answer: unknown, refusals: readonly CallRefusal[]): AnswerCheck<Answer> {
  if (refusals.length > 0) return { kind: "refused", refusals };
  // The reader that found no refusal read every member `Answer` states that the host reads, as its type.
  return { kind: "read", answer: answer as Answer };
}

/**
 * The most items each list of an answer may hold, by the member that holds it: a list longer
 * than its bound is refused at the list before any of its items is read. A list of a database's containers, objects,
 * details or tables, or a maintenance run's rows, may hold 2^20 items, and every other list, one within an answer, an
 * object or a path, 2^16. A `describeMany` request that sends a `limit` bounds its `details` by that limit instead, and
 * a slow queries or active sessions panel request its list by its `limit`, which `checkMonitoringPanelRequest` holds
 * to at most the bound here, so their bounds here are a health answer's and the most a panel's limit may be.
 * An index's `columns`, of an object or of an index statistics row, takes the bound of `columns`, and the index
 * statistics panel's list the bound of `indexes`, and an object edit outcome's `lost` the bound of `consequences`.
 * An overview's `metrics` are cards a person reads at a glance, so at most 12, and a session's sender's `tags` as many
 * as `readStatementSender` reads.
 * A key scan page's `keys` is bounded by its request's count, and by `keys` here only under a shape whose count is a
 * hint. A foreign key's `referencedPath` names one object, of at most two container levels, the most an engine's
 * manifest declares (`containerLevels`), and its name, so it holds at most three segments.
 */
export const ANSWER_LIST_MAX = Object.freeze({
  results: 65_536,
  warnings: 65_536,
  columns: 65_536,
  containers: 1_048_576,
  path: 65_536,
  referencedPath: 3,
  kinds: 65_536,
  objects: 1_048_576,
  readRanges: 65_536,
  indexes: 65_536,
  foreignKeys: 65_536,
  exclusionConstraints: 65_536,
  details: 1_048_576,
  slowQueries: 65_536,
  activeSessions: 65_536,
  tables: 1_048_576,
  storage: 65_536,
  rows: 1_048_576,
  fields: 65_536,
  facts: 65_536,
  provenLoss: 65_536,
  steps: 65_536,
  segments: 65_536,
  arguments: 65_536,
  trailing: 65_536,
  session: 65_536,
  consequences: 65_536,
  keys: 65_536,
  metrics: 12,
  tags: STATEMENT_SENDER_MAX.tags,
  stats: 64,
});

/** The most UTF-16 code units each text of an overview metric may hold, as `String.length` counts them. */
export const OVERVIEW_METRIC_TEXT_MAX = Object.freeze({ id: 64, label: 64, value: 128, detail: 512 });

/** The members a warning can have: its message, and its optional code and severity. */
const WARNING_MEMBERS: readonly string[] = Object.freeze(["message", "code", "severity"]);

/** The bounds of a statement figure's texts, in UTF-16 code units, as `OVERVIEW_METRIC_TEXT_MAX` counts an overview's. */
export const STAT_TEXT_MAX = Object.freeze({ key: 64, label: 120, value: 120, unit: 16, hint: 240 });

/** The rules an object upload answer is refused by, one for each way its request may have changed the server. */
type UploadAnswerRule =
  "upload-answer-unreadable" | "upload-write-answer-unreadable" | "upload-begin-answer-unreadable";

/** Where a reading of an answer puts what it refuses: the rule its check names, and the refusals found so far. */
interface Refusals {
  readonly rule:
    | "execute-answer-unreadable"
    | "batch-malformed"
    | "close-answer-unreadable"
    | "tree-answer-unreadable"
    | "source-answer-unreadable"
    | "panel-answer-unreadable"
    | "pool-stats-answer-unreadable"
    | "health-answer-unreadable"
    | "maintenance-run-answer-unreadable"
    | "maintenance-preview-answer-unreadable"
    | "cancel-answer-unreadable"
    | "end-scope-answer-unreadable"
    | "key-scan-answer-unreadable"
    | "content-answer-unreadable"
    | UploadAnswerRule
    | "agent-reading-answer-unreadable";
  readonly list: CallRefusal[];
}

/** Refuses the member at `pointer`, or, where `name` is given, the key `name` there, a key its form cannot have. */
function refuse(out: Refusals, pointer: string, name?: string): void {
  out.list.push(name === undefined ? { rule: out.rule, pointer } : { rule: out.rule, pointer, name });
}

/** How one value of an answer is read: each way it is not its form refused into `out`, pointed at `pointer`. */
type Form = (value: unknown, pointer: string, out: Refusals) => void;

/**
 * `form`, with a throw while it reads its value, a revoked Proxy or a trap that throws, refused at the value's pointer,
 * so no reading of an answer throws past its check. Every form that reads more than the value's type is guarded.
 */
function guarded(form: Form): Form {
  return (value, pointer, out) => {
    try {
      form(value, pointer, out);
    } catch {
      refuse(out, pointer);
    }
  };
}

/** The own property `key` of `target` (`readOwn`), or undefined, its pointer `at` refused, when reading it throws. */
function readAt(target: unknown, key: string, at: string, out: Refusals): OwnRead | undefined {
  try {
    return readOwn(target, key);
  } catch {
    refuse(out, at);
    return undefined;
  }
}

/**
 * Whether `target`, an object that does not own `key`, inherits it: whether any object on its prototype chain owns
 * `key`, read by descriptor, so no getter is called. A reading that throws, a revoked Proxy or a trap that throws, is
 * refused at `at`, and false is answered for it.
 */
function inheritsAt(target: unknown, key: string, at: string, out: Refusals): boolean {
  if (typeof target !== "object" || target === null) return false;
  try {
    for (let link: unknown = Object.getPrototypeOf(target); link !== null; link = Object.getPrototypeOf(link)) {
      if (Object.getOwnPropertyDescriptor(link, key) !== undefined) return true;
    }
    return false;
  } catch {
    refuse(out, at);
    return false;
  }
}

/**
 * The optional member `key` of `target`, at `at`, read as `form` where it is an own data value. One whose value is
 * `undefined` reads as absent, and an accessor is refused, and so is a member `target` does not own but inherits
 * (`inheritsAt`), since a reader of `target[key]` would find a value `form` never read.
 */
function optionalAt(target: unknown, key: string, at: string, out: Refusals, form: Form): void {
  const read = readAt(target, key, at, out);
  if (read === undefined) return;
  if (read.kind === "absent") {
    if (inheritsAt(target, key, at, out)) refuse(out, at);
  } else if (read.kind === "accessor") refuse(out, at);
  else if (read.value !== undefined) form(read.value, at, out);
}

/** Whether `value` is a count: a non-negative safe integer. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The length of the list at `pointer`, read once from its own data descriptor, so no `get` is run and no conversion
 * of it is made: a length that is not a count (`isCount`), or whose reading throws (`readAt`), is refused at the list,
 * and undefined is answered for either. Every later use of the length reads the number this answers.
 */
function lengthOf(list: readonly unknown[], pointer: string, out: Refusals): number | undefined {
  const read = readAt(list, "length", pointer, out);
  if (read === undefined) return undefined;
  if (read.kind === "data" && isCount(read.value)) return read.value;
  refuse(out, pointer);
  return undefined;
}

/** Whether `key` is an index of a list of `length` items: a canonical array index below the length. */
function isIndexOf(key: string, length: number): boolean {
  return /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < length;
}

/**
 * A list of `item` at most `bound` long: an own data array, refused at the list otherwise, whose length is read once
 * (`lengthOf`) and refused at the list where it is no count or past `bound`, before any item is read. Each index is
 * then read in order as an own data element of `item`, an accessor refused at its index, and the first hole is
 * refused at its index and ends the reading of the list. Where `closed`, an own key that is neither an index nor
 * `length` is refused by name, as a record's key outside its form is. `counted`, where given, is told the length of a
 * list within its bound.
 */
function listForm(item: Form, bound: number, closed: boolean, counted?: (length: number) => void): Form {
  return guarded((value, pointer, out) => {
    if (!Array.isArray(value)) {
      refuse(out, pointer);
      return;
    }
    const items: readonly unknown[] = value;
    const length = lengthOf(items, pointer, out);
    if (length === undefined) return;
    if (length > bound) {
      refuse(out, pointer);
      return;
    }
    counted?.(length);
    for (let index = 0; index < length; index++) {
      const at = pointerTo(pointer, index);
      const read = readAt(items, String(index), at, out);
      if (read === undefined) continue;
      if (read.kind === "absent") {
        refuse(out, at);
        return;
      }
      if (read.kind === "data") item(read.value, at, out);
      else refuse(out, at);
    }
    if (!closed) return;
    for (const key of Object.getOwnPropertyNames(items)) {
      if (key !== "length" && !isIndexOf(key, length)) refuse(out, pointerTo(pointer, key), key);
    }
  });
}

/**
 * The warning at `pointer`, the SDK's `Warning`: no plain record, refused once at its pointer; any own key but its
 * message, code and severity, named; a message that is missing, an accessor or not text; a code that is an accessor or
 * neither text nor a number; a severity that is an accessor or not text.
 */
const warningForm: Form = guarded((warning, pointer, out) => {
  if (!isPlainRecord(warning)) {
    refuse(out, pointer);
    return;
  }
  for (const key of Object.getOwnPropertyNames(warning)) {
    if (!WARNING_MEMBERS.includes(key)) refuse(out, pointerTo(pointer, key), key);
  }
  const messageAt = pointerTo(pointer, "message");
  const message = readAt(warning, "message", messageAt, out);
  if (message !== undefined && (message.kind !== "data" || typeof message.value !== "string")) {
    refuse(out, messageAt);
  }
  const codeAt = pointerTo(pointer, "code");
  const code = readAt(warning, "code", codeAt, out);
  if (
    code !== undefined &&
    (code.kind === "accessor" ||
      (code.kind === "data" &&
        code.value !== undefined &&
        typeof code.value !== "string" &&
        typeof code.value !== "number"))
  ) {
    refuse(out, codeAt);
  }
  const severityAt = pointerTo(pointer, "severity");
  const severity = readAt(warning, "severity", severityAt, out);
  if (
    severity !== undefined &&
    (severity.kind === "accessor" ||
      (severity.kind === "data" && severity.value !== undefined && typeof severity.value !== "string"))
  ) {
    refuse(out, severityAt);
  }
});

/**
 * The first result's columns, or the ones a batch adds to them, a list that can key a row (`listForm`, bounded by what
 * `seen`, the names the result has so far, leaves of `ANSWER_LIST_MAX.columns`): a column that is no object, or whose
 * name is missing, an accessor, not text or empty, refused at the name's pointer, and a name an earlier column of the
 * result already has, refused at the later column's name. A column whose name is read then has its vector shape read
 * (`optionalAt`, `vectorShapeForm`). A fresh form for each list, which adds the names it reads to `seen`.
 */
function columnListForm(seen = new Set<string>()): Form {
  const column: Form = (value, pointer, out) => {
    const at = pointerTo(pointer, "name");
    const name = readAt(value, "name", at, out);
    if (name === undefined) return;
    if (name.kind !== "data" || typeof name.value !== "string" || name.value === "" || seen.has(name.value)) {
      refuse(out, at);
      return;
    }
    seen.add(name.value);
    optionalAt(value, "vector", pointerTo(pointer, "vector"), out, vectorShapeForm);
  };
  return listForm(column, ANSWER_LIST_MAX.columns - seen.size, false);
}

/**
 * `columns`, the ones a batch adds to a result whose columns are named `names` so far, read as the first result's are:
 * the list itself, typed, its names added to `names`, where nothing is refused, and its refusals as `batch-malformed`,
 * pointed into the batch, otherwise. Never throws.
 */
export function checkNewColumns(columns: unknown, names: Set<string>): AnswerCheck<readonly Column[]> {
  const out: Refusals = { rule: "batch-malformed", list: [] };
  columnListForm(names)(columns, "/newColumns", out);
  return checked(columns, out.list);
}

/** What a result or its end states of itself, as that its rows are sparse or a bound ended them: true, its only value. */
const statedForm: Form = (value, pointer, out) => {
  if (value !== true) refuse(out, pointer);
};

/** A result's JSON texts: an object that can be walked. No text is asked for here: the host reads each as it walks them. */
const jsonTextsForm: Form = guarded((value, pointer, out) => {
  if (typeof value !== "object" || value === null || typeof Reflect.get(value, Symbol.iterator) !== "function") {
    refuse(out, pointer);
  }
});

/**
 * The result list at `pointer`: an own data array, refused at the list otherwise, whose length is read once
 * (`lengthOf`) and refused at the list where it is no count or past `ANSWER_LIST_MAX.results`. Only its first result
 * is read, as an own data element: its columns (`columnListForm`), an own row count that is an accessor or not a
 * count, and, each where it states one (`optionalAt`), that its rows are sparse and that its statement runs whole
 * (`statedForm`) and its JSON texts (`jsonTextsForm`). A row count, a statement or texts it does not have are not
 * refused: a provider gives each only where its result has it. A first result that is no object, a hole or an accessor,
 * has no columns. No later result is read.
 */
const resultsForm: Form = guarded((value, pointer, out) => {
  if (!Array.isArray(value)) {
    refuse(out, pointer);
    return;
  }
  const results: readonly unknown[] = value;
  const length = lengthOf(results, pointer, out);
  if (length === undefined) return;
  if (length > ANSWER_LIST_MAX.results) {
    refuse(out, pointer);
    return;
  }
  if (length === 0) return;
  const firstAt = pointerTo(pointer, 0);
  const first = readAt(results, "0", firstAt, out);
  if (first === undefined) return;
  const source = first.kind === "data" ? first.value : undefined;
  const columnsAt = pointerTo(firstAt, "columns");
  const columns = readAt(source, "columns", columnsAt, out);
  if (columns !== undefined) {
    if (columns.kind === "data") columnListForm()(columns.value, columnsAt, out);
    else refuse(out, columnsAt);
  }
  const rowCountAt = pointerTo(firstAt, "rowCount");
  const rowCount = readAt(source, "rowCount", rowCountAt, out);
  if (
    rowCount !== undefined &&
    (rowCount.kind === "accessor" ||
      (rowCount.kind === "data" && rowCount.value !== undefined && !isCount(rowCount.value)))
  ) {
    refuse(out, rowCountAt);
  }
  optionalAt(source, "sparseRows", pointerTo(firstAt, "sparseRows"), out, statedForm);
  optionalAt(source, "runsWhole", pointerTo(firstAt, "runsWhole"), out, statedForm);
  optionalAt(source, "jsonTexts", pointerTo(firstAt, "jsonTexts"), out, jsonTextsForm);
});

/** The warning list: each warning (`warningForm`), bounded by `ANSWER_LIST_MAX.warnings` (`listForm`). */
const warningListForm = listForm(warningForm, ANSWER_LIST_MAX.warnings, false);

/** One `QueryStat` at `pointer`: a closed record whose texts fit their bounds and whose key is unique in `seen`. */
function statForm(seen: Set<string>): Form {
  const boundedText =
    (max: number, filled: boolean): Form =>
    (value, pointer, out) => {
      if (typeof value !== "string" || value.length > max || (filled && value.length === 0)) refuse(out, pointer);
    };
  return recordForm<QueryStat>({
    key: required((value, pointer, out) => {
      if (typeof value !== "string" || value.length === 0 || value.length > STAT_TEXT_MAX.key || seen.has(value)) {
        refuse(out, pointer);
        return;
      }
      seen.add(value);
    }),
    label: required(boundedText(STAT_TEXT_MAX.label, true)),
    value: required((value, pointer, out) => {
      const valid =
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && value.length <= STAT_TEXT_MAX.value);
      if (!valid) refuse(out, pointer);
    }),
    unit: optional(boundedText(STAT_TEXT_MAX.unit, false)),
    hint: optional(boundedText(STAT_TEXT_MAX.hint, false)),
    inline: optional(statedForm),
  });
}

/**
 * Every way `answer`, what a console execute answered, is not readable where the host reads it, in this order: the
 * result list at `/results` (`resultsForm`); the execution time at `/executionTimeMs`, a finite non-negative number;
 * the warning list at `/warnings` (`warningListForm`). A member that is missing, an accessor or not of its type is
 * refused at its pointer, a key a warning cannot have is named, and no refusal carries a value. An answer that is no
 * object has none of its members. A reading that throws, a revoked Proxy or a trap that throws, is refused at the
 * pointer being read, so this never throws.
 */
function executeAnswerRefusals(answer: unknown): readonly CallRefusal[] {
  const out: Refusals = { rule: "execute-answer-unreadable", list: [] };
  const results = readAt(answer, "results", "/results", out);
  if (results !== undefined) {
    if (results.kind === "data") resultsForm(results.value, "/results", out);
    else refuse(out, "/results");
  }
  const executionTimeMs = readAt(answer, "executionTimeMs", "/executionTimeMs", out);
  if (
    executionTimeMs !== undefined &&
    (executionTimeMs.kind !== "data" ||
      typeof executionTimeMs.value !== "number" ||
      !Number.isFinite(executionTimeMs.value) ||
      executionTimeMs.value < 0)
  ) {
    refuse(out, "/executionTimeMs");
  }
  const warnings = readAt(answer, "warnings", "/warnings", out);
  if (warnings !== undefined) {
    if (warnings.kind === "data") warningListForm(warnings.value, "/warnings", out);
    else refuse(out, "/warnings");
  }
  optionalAt(answer, "stats", "/stats", out, listForm(statForm(new Set<string>()), ANSWER_LIST_MAX.stats, false));
  return out.list;
}

/**
 * `answer`, what a console execute answered, read where the host reads it (`executeAnswerRefusals`): the answer itself,
 * typed as the SDK's `ExecuteAnswer`, where no member the host reads here is refused, and the refusals otherwise. The
 * members it does not read are read where the module's docblock says. Never throws.
 */
export function checkExecuteAnswer(answer: unknown): AnswerCheck<ExecuteAnswer> {
  return checked(answer, executeAnswerRefusals(answer));
}

/** Text. */
const textForm: Form = (value, pointer, out) => {
  if (typeof value !== "string") refuse(out, pointer);
};

/** A boolean. */
const flagForm: Form = (value, pointer, out) => {
  if (typeof value !== "boolean") refuse(out, pointer);
};

/** A count: a non-negative safe integer, as an execute answer's row count is read. */
const countForm: Form = (value, pointer, out) => {
  if (!isCount(value)) refuse(out, pointer);
};

/** A column's provenance: the one word the SDK states, `"sampled"`. */
const provenanceForm: Form = (value, pointer, out) => {
  if (value !== "sampled") refuse(out, pointer);
};

/** A tree answer's list of `item`, closed over its indexes and `length`, at most `bound` long (`listForm`). */
function treeListForm(item: Form, bound: number, counted?: (length: number) => void): Form {
  return listForm(item, bound, true, counted);
}

/** A member a record form reads where the SDK type requires it. */
interface RequiredMember {
  readonly required: Form;
}

/** A member a record form reads where the SDK type admits a value without it. */
interface OptionalMember {
  readonly optional: Form;
}

/**
 * One entry per member of the SDK type `T`, `required` or `optional` as the member is: a member is optional exactly
 * when `T` admits a value without it, the rule of the frame reader's `ShapeOf`. So a member added to an answer type, or
 * a member's optionality changed, fails typecheck here until its form names it as the type has it.
 */
type AnswerShape<T> = {
  readonly [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? OptionalMember : RequiredMember;
};

/** The members of a record form, by key, whatever SDK type they were declared against. */
type Members = Readonly<Record<string, RequiredMember | OptionalMember>>;

const required = (form: Form): RequiredMember => ({ required: form });
const optional = (form: Form): OptionalMember => ({ optional: form });

/** `shape`, declared against the SDK type `T`, as the members of one arm of a union (`chosenForm`). */
function armOf<T>(shape: AnswerShape<T>): Members {
  return shape;
}

/**
 * A closed record of `members`, read in the answer's order: a plain record, refused once at its pointer otherwise.
 * Each own key is read in the answer's order: a key `members` does not name is refused by name, except a key of
 * `absentKeys` whose value is `undefined`, which reads as absent; an accessor is refused at its pointer, and a data
 * member is read as its form, except an optional member whose value is `undefined`, which reads as absent. A required
 * member the record does not have is then refused at its pointer, in the members' order.
 */
function closedForm(members: Members, absentKeys: readonly string[]): Form {
  return guarded((value, pointer, out) => {
    if (!isPlainRecord(value)) {
      refuse(out, pointer);
      return;
    }
    const keys = Object.getOwnPropertyNames(value);
    for (const key of keys) {
      const at = pointerTo(pointer, key);
      const member = Object.hasOwn(members, key) ? members[key] : undefined;
      const read = readAt(value, key, at, out);
      if (read === undefined) continue;
      if (member === undefined) {
        if (!(absentKeys.includes(key) && read.kind === "data" && read.value === undefined)) refuse(out, at, key);
      } else if (read.kind !== "data") refuse(out, at);
      else if ("required" in member) member.required(read.value, at, out);
      else if (read.value !== undefined) member.optional(read.value, at, out);
    }
    for (const [key, member] of Object.entries(members)) {
      if ("required" in member && !keys.includes(key)) refuse(out, pointerTo(pointer, key));
    }
  });
}

/** A closed record of the SDK type `T`, read as `shape` names its members (`closedForm`). */
function recordForm<T>(shape: AnswerShape<T>): Form {
  return closedForm(shape, []);
}

/** A column's vector kinds, element types and sparse cell encodings: the vocabularies of the SDK's `VectorColumnShape`. */
const VECTOR_KINDS = Object.freeze<Record<VectorColumnShape["kind"], true>>({ dense: true, sparse: true, multi: true });
const VECTOR_DTYPES = Object.freeze<Record<VectorColumnShape["dtype"], true>>({
  float32: true,
  float64: true,
  float16: true,
  bfloat16: true,
  int8: true,
  uint8: true,
  binary: true,
});
const SPARSE_ENCODINGS = Object.freeze<Record<NonNullable<VectorColumnShape["sparseEncoding"]>, true>>({
  "index-map": true,
  "indices-values": true,
});

/** Null, or a count (`isCount`). */
const nullOrCountForm: Form = (value, pointer, out) => {
  if (value !== null && !isCount(value)) refuse(out, pointer);
};

/**
 * A column's vector shape, the SDK's `VectorColumnShape` closed (`recordForm`): its kind, element type and sparse
 * encoding each one of its vocabulary's words, and its dimension null or a count. A shape whose record is read with no
 * refusal is then held to its pairing: a sparse column states its encoding, refused at `sparseEncoding` where it does
 * not, and a dense or multi column states none, refused there where it does. Each member is read once, so the pairing
 * reads the values the record's forms read.
 */
const vectorShapeForm: Form = guarded((value, pointer, out) => {
  let kind: unknown;
  let sparseEncoding: unknown;
  const before = out.list.length;
  const kindForm = wordForm(VECTOR_KINDS);
  const encodingForm = wordForm(SPARSE_ENCODINGS);
  recordForm<VectorColumnShape>({
    kind: required((read, at, into) => {
      kind = read;
      kindForm(read, at, into);
    }),
    dtype: required(wordForm(VECTOR_DTYPES)),
    dimension: required(nullOrCountForm),
    sparseEncoding: optional((read, at, into) => {
      sparseEncoding = read;
      encodingForm(read, at, into);
    }),
  })(value, pointer, out);
  if (out.list.length !== before) return;
  if ((kind === "sparse") !== (sparseEncoding !== undefined)) refuse(out, pointerTo(pointer, "sparseEncoding"));
});

/**
 * A record of one of the closed forms of a union's arms, chosen by the first of `arms` whose key the record has as its
 * own accessor or as its own data property with a value, `otherwise` when it has none of them. A member of another
 * arm present with the value `undefined` reads as absent in the arm chosen, as an optional member does, so no
 * undefined member chooses an arm or is refused in one; one with a value is refused by name, as any key the arm cannot
 * have.
 */
function chosenForm(arms: readonly (readonly [string, Members])[], otherwise: Members): Form {
  const all = [...arms.map(([, members]) => members), otherwise];
  const keysOf = (members: Members): readonly string[] => [
    ...new Set(all.flatMap((other) => Object.keys(other)).filter((key) => !Object.hasOwn(members, key))),
  ];
  const forms = arms.map(([key, members]) => [key, closedForm(members, keysOf(members))] as const);
  const fallback = closedForm(otherwise, keysOf(otherwise));
  return guarded((value, pointer, out) => {
    const chosen = forms.find(([key]) => {
      const read = readOwn(value, key);
      return read.kind === "accessor" || (read.kind === "data" && read.value !== undefined);
    });
    (chosen === undefined ? fallback : chosen[1])(value, pointer, out);
  });
}

/** A path: its segments, each text. */
const pathForm = treeListForm(textForm, ANSWER_LIST_MAX.path);

/** Text that is not empty. */
const nameForm: Form = (value, pointer, out) => {
  if (typeof value !== "string" || value === "") refuse(out, pointer);
};

/**
 * A foreign key's referenced table's path: one to `ANSWER_LIST_MAX.referencedPath` segments, none empty, since an
 * empty path wrote `REFERENCES ` naming no table.
 */
const referencedPathForm: Form = guarded((value, pointer, out) => {
  if (Array.isArray(value) && value.length === 0) refuse(out, pointer);
  else treeListForm(nameForm, ANSWER_LIST_MAX.referencedPath)(value, pointer, out);
});

/** The SDK's `Container`. */
const containerForm = recordForm<Container>({
  path: required(pathForm),
  name: required(textForm),
  level: required(countForm),
  isSessionDefault: optional(flagForm),
  kinds: optional(treeListForm(textForm, ANSWER_LIST_MAX.kinds)),
});

/** A kind count read from a bounded sample, the form that says what bounded it. */
type SampledCount = Extract<KindCount, { readonly sampledFrom: string }>;

/** A counted kind: a count, and the sentence for what bounded it where it was read from a bounded sample. */
type CountedKind = Omit<SampledCount, "sampledFrom"> & Partial<Pick<SampledCount, "sampledFrom">>;

/** The SDK's `KindCount`: the engine's sentence when it has an own `unavailable` with a value, a count otherwise. */
const kindCountForm = chosenForm(
  [["unavailable", armOf<Extract<KindCount, { readonly unavailable: string }>>({ unavailable: required(textForm) })]],
  armOf<CountedKind>({ count: required(countForm), sampledFrom: optional(textForm) }),
);

/** A count answer's counts: a plain record whose every own key is a kind, any text, and every value a `KindCount`. */
const countsForm: Form = guarded((value, pointer, out) => {
  if (!isPlainRecord(value)) {
    refuse(out, pointer);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const at = pointerTo(pointer, key);
    const read = readAt(value, key, at, out);
    if (read === undefined) continue;
    if (read.kind === "data") kindCountForm(read.value, at, out);
    else refuse(out, at);
  }
});

/** The SDK's `ObjectReadRange`: one key, every key under a prefix, or a range, told apart by their own keys. */
const readRangeForm = chosenForm(
  [
    ["key", armOf<Extract<ObjectReadRange, { readonly key: string }>>({ key: required(textForm) })],
    ["prefix", armOf<Extract<ObjectReadRange, { readonly prefix: string }>>({ prefix: required(textForm) })],
  ],
  armOf<Extract<ObjectReadRange, { readonly start: string }>>({
    start: required(textForm),
    end: required(textForm),
  }),
);

/** The SDK's `DatabaseObject`. */
const objectForm = recordForm<DatabaseObject>({
  path: required(pathForm),
  name: required(textForm),
  kind: required(textForm),
  status: optional(textForm),
  rowCount: optional(countForm),
  sizeBytes: optional(countForm),
  readRanges: optional(treeListForm(readRangeForm, ANSWER_LIST_MAX.readRanges)),
});

/** The SDK's `ColumnSchema`. */
const columnForm = recordForm<ColumnSchema>({
  name: required(textForm),
  type: required(textForm),
  baseType: optional(textForm),
  declaredType: optional(textForm),
  nullable: required(flagForm),
  isPrimary: required(flagForm),
  defaultValue: optional(textForm),
  defaultExpression: optional(textForm),
  provenance: optional(provenanceForm),
  projectable: optional(flagForm),
});

/** The kinds of constraint an index states as its owner. */
const INDEX_CONSTRAINTS = Object.freeze<Record<NonNullable<IndexSchema["constraint"]>, true>>({
  "primary-key": true,
  unique: true,
  "foreign-key": true,
  exclusion: true,
});

const indexListForm = treeListForm(
  recordForm<IndexSchema>({
    name: required(textForm),
    columns: required(treeListForm(textForm, ANSWER_LIST_MAX.columns)),
    unique: required(flagForm),
    constraint: optional(wordForm(INDEX_CONSTRAINTS)),
  }),
  ANSWER_LIST_MAX.indexes,
);
const indexesUnavailableForm = recordForm<Extract<ObjectDetail["indexes"], { readonly unavailable: string }>>({
  unavailable: required(textForm),
});

/** An object's indexes: a list of the SDK's `IndexSchema`, or the engine's sentence where the read was refused. */
const indexesForm: Form = guarded((value, pointer, out) => {
  (Array.isArray(value) ? indexListForm : indexesUnavailableForm)(value, pointer, out);
});

/** The SDK's `ObjectDetail`. */
const detailForm = recordForm<ObjectDetail>({
  path: required(pathForm),
  columns: required(treeListForm(columnForm, ANSWER_LIST_MAX.columns)),
  indexes: required(indexesForm),
  foreignKeys: required(
    treeListForm(
      recordForm<ForeignKeySchema>({
        columnName: required(textForm),
        referencedTable: required(textForm),
        referencedPath: optional(referencedPathForm),
        referencedColumn: required(textForm),
      }),
      ANSWER_LIST_MAX.foreignKeys,
    ),
  ),
  exclusionConstraints: optional(
    treeListForm(
      recordForm<ExclusionConstraintSchema>({ name: required(textForm), definition: required(textForm) }),
      ANSWER_LIST_MAX.exclusionConstraints,
    ),
  ),
});

const countAnswerForm = recordForm<TreeCountAnswer>({ counts: required(countsForm) });
const listAnswerForm = recordForm<TreeListAnswer>({
  objects: required(treeListForm(objectForm, ANSWER_LIST_MAX.objects)),
});
const describeAnswerForm = recordForm<TreeDescribeAnswer>({ detail: required(detailForm) });
const truncatedForm = recordForm<NonNullable<ObjectDetailBatch["truncated"]>>({
  limit: required(countForm),
  reason: required(textForm),
});

/**
 * Every way `answer`, what an `objects.tree` call answered `request`, is not its action's form, as
 * `tree-answer-unreadable` at a pointer into the answer: a `containers` request answers `TreeContainersAnswer`, a
 * `count` request `TreeCountAnswer`, a `list` request `TreeListAnswer`, a `describe` request `TreeDescribeAnswer` and a
 * `describeMany` request `ObjectDetailBatch`, each record and each list closed over the members the SDK's object tree
 * types state, every count a non-negative safe integer, and every list at most its bound long: a `describeMany`
 * request's `limit` for its details where it sends one, and its member's `ANSWER_LIST_MAX` otherwise. It also refuses
 * `needsConfiguration` sent with a `parent` or beside a container, from the sentence and the container
 * list's length its forms read, so every member is read once. An optional member present as an own `undefined` reads
 * as absent, as does a member of another arm of a union; a getter is refused, never called, an inherited property is
 * never read, and no refusal carries a value. A reading that throws, a revoked Proxy or a trap that throws, is refused
 * at the pointer being read, so this never throws. An action no form exists for is not this check's, and answers no
 * refusal.
 */
function treeAnswerRefusals(request: TreeRequest, answer: unknown): readonly CallRefusal[] {
  const out: Refusals = { rule: "tree-answer-unreadable", list: [] };
  switch (request.action) {
    case "containers": {
      const read = { listed: 0, sentence: false };
      recordForm<TreeContainersAnswer>({
        containers: required(
          treeListForm(containerForm, ANSWER_LIST_MAX.containers, (length) => {
            read.listed = length;
          }),
        ),
        needsConfiguration: optional((value, pointer, into) => {
          textForm(value, pointer, into);
          read.sentence = typeof value === "string";
        }),
      })(answer, "", out);
      if (read.sentence && (request.parent !== undefined || read.listed > 0)) refuse(out, "/needsConfiguration");
      break;
    }
    case "count":
      countAnswerForm(answer, "", out);
      break;
    case "list":
      listAnswerForm(answer, "", out);
      break;
    case "describe":
      describeAnswerForm(answer, "", out);
      break;
    case "describeMany":
      recordForm<ObjectDetailBatch>({
        details: required(treeListForm(detailForm, request.limit ?? ANSWER_LIST_MAX.details)),
        truncated: optional(truncatedForm),
      })(answer, "", out);
      break;
  }
  return out.list;
}

/**
 * `answer`, what an `objects.tree` call answered `request`, read against its action's form (`treeAnswerRefusals`):
 * the answer itself, typed as that form (`TreeAnswerOf`), where nothing is refused, and the refusals otherwise. Never
 * throws.
 */
export function checkTreeAnswer<R extends TreeRequest>(
  request: R,
  answer: unknown,
): AnswerCheck<TreeAnswerOf<R["action"]>> {
  return checked(answer, treeAnswerRefusals(request, answer));
}

/** Filled text: text that is not empty and not whitespace only. */
const filledForm: Form = (value, pointer, out) => {
  if (typeof value !== "string" || value.trim() === "") refuse(out, pointer);
};

/** Whether `value` is a sentence of a source document: filled text at most `SOURCE_CHARACTER_LIMIT` long. */
function isSentence(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= SOURCE_CHARACTER_LIMIT;
}

/** A sentence of a source document (`isSentence`). */
const sentenceForm: Form = (value, pointer, out) => {
  if (!isSentence(value)) refuse(out, pointer);
};

/** One of the words `words` has as its own keys: a vocabulary the SDK's types state only as a union. */
function wordForm(words: Readonly<Record<string, true>>): Form {
  return (value, pointer, out) => {
    if (typeof value !== "string" || !Object.hasOwn(words, value)) refuse(out, pointer);
  };
}

/** Exactly the value `expected`. */
function exactlyForm(expected: unknown): Form {
  return (value, pointer, out) => {
    if (value !== expected) refuse(out, pointer);
  };
}

/** A readable part. */
type ReadablePart = Extract<ObjectSourcePart, { readonly text: string }>;

/** A readable part's forms, a key per word of the SDK's union, so a word added to it fails typecheck here. */
const SOURCE_FORMS = Object.freeze<Record<ReadablePart["form"], true>>({ complete: true, partial: true });

/** A readable part's origins, a key per word of the SDK's union, so a word added to it fails typecheck here. */
const SOURCE_ORIGINS = Object.freeze<Record<ReadablePart["origin"], true>>({
  stored: true,
  regenerated: true,
  rendered: true,
});

/** A part the engine answers its sentence for: a refusal, or a statement where it is marked so. */
type SentencePart = Omit<Extract<ObjectSourcePart, { readonly statement: true }>, "statement"> &
  Partial<Pick<Extract<ObjectSourcePart, { readonly statement: true }>, "statement">>;

/** The SDK's `ObjectPartEdit`: refused with the engine's sentence where it has an own `reason`, offered otherwise. */
const editForm = chosenForm(
  [
    [
      "reason",
      armOf<Extract<ObjectPartEdit, { readonly offered: false }>>({
        offered: required(exactlyForm(false)),
        reason: required(sentenceForm),
      }),
    ],
  ],
  armOf<Extract<ObjectPartEdit, { readonly offered: true }>>({ offered: required(exactlyForm(true)) }),
);

/**
 * The parts of one source answer: a list of one to `SOURCE_PART_LIMIT` parts, each a readable part or, where it has an
 * own `unavailable`, the engine's sentence, with `statement` only `true`; each id a sentence no earlier part's id is.
 * A fresh form for each answer, since it holds the ids it has read.
 */
function partListForm(): Form {
  const ids = new Set<string>();
  const idForm: Form = (value, pointer, out) => {
    if (!isSentence(value) || ids.has(value)) {
      refuse(out, pointer);
      return;
    }
    ids.add(value);
  };
  const partForm = chosenForm(
    [
      [
        "unavailable",
        armOf<SentencePart>({
          id: required(idForm),
          label: required(sentenceForm),
          unavailable: required(sentenceForm),
          statement: optional(exactlyForm(true)),
        }),
      ],
    ],
    armOf<ReadablePart>({
      id: required(idForm),
      label: required(sentenceForm),
      text: required(filledForm),
      language: required(sentenceForm),
      form: required(wordForm(SOURCE_FORMS)),
      origin: required(wordForm(SOURCE_ORIGINS)),
      truncated: optional(
        recordForm<NonNullable<ReadablePart["truncated"]>>({
          limit: required(countForm),
          reason: required(sentenceForm),
        }),
      ),
      edit: optional(editForm),
    }),
  );
  return guarded((value, pointer, out) => {
    let empty = false;
    listForm(partForm, SOURCE_PART_LIMIT, true, (length) => {
      empty = length === 0;
    })(value, pointer, out);
    if (empty) refuse(out, pointer);
  });
}

/**
 * The path a source answer names: a list of text exactly the request's `expected` path, its length refused at the list
 * before any segment is read, and a segment other than the request's refused at its index.
 */
function echoedPathForm(expected: readonly string[]): Form {
  return guarded((value, pointer, out) => {
    const segments = new Map(expected.map((segment, index) => [pointerTo(pointer, index), segment]));
    let echoed = true;
    const segmentForm: Form = (segment, at, into) => {
      if (echoed && segment !== segments.get(at)) refuse(into, at);
    };
    treeListForm(segmentForm, ANSWER_LIST_MAX.path, (length) => {
      if (length === expected.length) return;
      echoed = false;
      refuse(out, pointer);
    })(value, pointer, out);
  });
}

/**
 * Every way `answer`, what an `objects.source` call answered `request`, is not the SDK's closed source document, as `source-answer-unreadable` at a pointer into the answer: a plain record of exactly `path`, the
 * request's path segment by segment (`echoedPathForm`), `kind`, the request's kind, and `parts` (`partListForm`). An
 * optional member present as an own `undefined` reads as absent, as does a member of another form of a part; a getter
 * is refused, never called, an inherited property is never read, and no refusal carries a value. A reading that
 * throws, a revoked Proxy or a trap that throws, is refused at the pointer being read, so this never throws.
 */
function sourceAnswerRefusals(request: SourceRequest, answer: unknown): readonly CallRefusal[] {
  const out: Refusals = { rule: "source-answer-unreadable", list: [] };
  recordForm<ObjectSourceDocument>({
    path: required(echoedPathForm(request.path)),
    kind: required(exactlyForm(request.kind)),
    parts: required(partListForm()),
  })(answer, "", out);
  return out.list;
}

/**
 * `answer`, what an `objects.source` call answered `request`, read against the SDK's closed source document
 * (`sourceAnswerRefusals`): the answer itself, typed as `ObjectSourceDocument`, where nothing is refused, and the
 * refusals otherwise. A text past `SOURCE_CHARACTER_LIMIT` is read, not refused: `boundSourceAnswer` cuts it. Never
 * throws.
 */
export function checkSourceAnswer(request: SourceRequest, answer: unknown): AnswerCheck<ObjectSourceDocument> {
  return checked(answer, sourceAnswerRefusals(request, answer));
}

/** A measure, a time, a ratio or a rate: a finite non-negative number, as an execute answer's execution time is read. */
const measureForm: Form = (value, pointer, out) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) refuse(out, pointer);
};

/** A date: a `Date` whose time is a number, as the value codec reads one (its `ts` tag). */
const dateForm: Form = guarded((value, pointer, out) => {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) refuse(out, pointer);
});

/** A session's id: a count or text. */
const pidForm: Form = (value, pointer, out) => {
  if (typeof value !== "string" && !isCount(value)) refuse(out, pointer);
};

/** The SDK's `SessionActivity`, one entry per word, so a word added to the type fails typecheck here until it is read. */
const ACTIVITIES: Readonly<Record<SessionActivity, true>> = Object.freeze({
  active: true,
  idle: true,
  "idle-in-transaction": true,
  waiting: true,
  other: true,
});

/** A session's activity: one word of the SDK's `SessionActivity`. */
const activityForm: Form = (value, pointer, out) => {
  if (typeof value !== "string" || !Object.hasOwn(ACTIVITIES, value)) refuse(out, pointer);
};

/**
 * A closed list of `item`, at most `bound` long, as every list of a monitoring or maintenance answer; `counted`, where
 * given, is told its length (`listForm`).
 */
function closedListForm(item: Form, bound: number, counted?: (length: number) => void): Form {
  return listForm(item, bound, true, counted);
}

/** An overview metric's unit and status: the vocabularies of the SDK's `OverviewMetric`. */
const METRIC_UNITS: Readonly<Record<OverviewMetricUnit, true>> = Object.freeze({
  count: true,
  "per-second": true,
  bytes: true,
  percent: true,
  milliseconds: true,
});
const METRIC_STATUSES: Readonly<Record<OverviewMetricStatus, true>> = Object.freeze({
  ok: true,
  warning: true,
  critical: true,
});

/** Filled text (`filledForm`) at most `bound` long. */
function shortTextForm(bound: number): Form {
  return (value, pointer, out) => {
    if (typeof value !== "string" || value.trim() === "" || value.length > bound) refuse(out, pointer);
  };
}

/** An overview metric's id: lower-case letters, digits and single hyphens, beginning with a letter. */
const METRIC_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * An overview's metrics, the SDK's `OverviewMetric` each, at most `ANSWER_LIST_MAX.metrics`: an id no earlier metric
 * has, refused at the later metric's id, a finite number or a short text, and a unit beside a number alone, refused at
 * `unit` otherwise.
 */
const metricListForm: Form = (value, pointer, out) => {
  const seen = new Set<string>();
  const metricForm: Form = guarded((metric, at, into) => {
    let figure: unknown;
    let unit: unknown;
    recordForm<OverviewMetric>({
      id: required((read, idAt, found) => {
        const isId = typeof read === "string" && read.length <= OVERVIEW_METRIC_TEXT_MAX.id && METRIC_ID.test(read);
        if (!isId || seen.has(read)) refuse(found, idAt);
        else seen.add(read);
      }),
      label: required(shortTextForm(OVERVIEW_METRIC_TEXT_MAX.label)),
      value: required((read, valueAt, found) => {
        figure = read;
        if (typeof read === "number") {
          if (!Number.isFinite(read)) refuse(found, valueAt);
        } else shortTextForm(OVERVIEW_METRIC_TEXT_MAX.value)(read, valueAt, found);
      }),
      unit: optional((read, unitAt, found) => {
        unit = read;
        wordForm(METRIC_UNITS)(read, unitAt, found);
      }),
      status: optional(wordForm(METRIC_STATUSES)),
      detail: optional(shortTextForm(OVERVIEW_METRIC_TEXT_MAX.detail)),
    })(metric, at, into);
    if (typeof figure === "string" && typeof unit === "string" && Object.hasOwn(METRIC_UNITS, unit))
      refuse(into, pointerTo(at, "unit"));
  });
  closedListForm(metricForm, ANSWER_LIST_MAX.metrics)(value, pointer, out);
};

/** The SDK's `DatabaseOverview`. */
const overviewForm = recordForm<DatabaseOverview>({
  version: required(textForm),
  uptime: required(textForm),
  startTime: optional(dateForm),
  activeConnections: optional(countForm),
  maxConnections: required(countForm),
  databaseSize: required(textForm),
  databaseSizeBytes: optional(countForm),
  tableCount: required(countForm),
  tableCountSampledFrom: optional(textForm),
  indexCount: required(countForm),
  metrics: optional(metricListForm),
});

/** The SDK's `PerformanceMetrics`. */
const performanceForm = recordForm<PerformanceMetrics>({
  cacheHitRatio: optional(measureForm),
  cacheHitAdvice: optional(textForm),
  transactionsPerSecond: optional(measureForm),
  queriesPerSecond: optional(measureForm),
  bufferPoolUsage: optional(measureForm),
  deadlocks: optional(countForm),
  checkpointWriteTime: optional(textForm),
});

/** The SDK's `SlowQueryStats`. */
const slowQueryStatsForm = recordForm<SlowQueryStats>({
  queryId: optional(textForm),
  query: required(textForm),
  calls: required(countForm),
  totalTime: required(measureForm),
  avgTime: required(measureForm),
  minTime: optional(measureForm),
  maxTime: optional(measureForm),
  rows: required(countForm),
  sharedBlksHit: optional(countForm),
  sharedBlksRead: optional(countForm),
});

/** One thing a statement's comment says, the SDK's `StatementTag`, each text filled and within its bound. */
const statementTagForm = recordForm<StatementTag>({
  key: required(shortTextForm(STATEMENT_SENDER_MAX.key)),
  value: required(shortTextForm(STATEMENT_SENDER_MAX.text)),
});

/**
 * Who a session's statement says sent it, the SDK's `StatementSender`: a filled text within its bound for its name and
 * its part, one of them at least, refused at the sender otherwise, and one to `ANSWER_LIST_MAX.tags` tags.
 */
const statementSenderForm: Form = guarded((value, pointer, out) => {
  recordForm<StatementSender>({
    name: optional(shortTextForm(STATEMENT_SENDER_MAX.text)),
    part: optional(shortTextForm(STATEMENT_SENDER_MAX.text)),
    tags: required((tags, at, found) => {
      let empty = false;
      closedListForm(statementTagForm, ANSWER_LIST_MAX.tags, (length) => {
        empty = length === 0;
      })(tags, at, found);
      if (empty) refuse(found, at);
    }),
  })(value, pointer, out);
  const states = (key: string): boolean => {
    const read = readOwn(value, key);
    return read.kind === "accessor" || (read.kind === "data" && read.value !== undefined);
  };
  if (isPlainRecord(value) && !states("name") && !states("part")) refuse(out, pointer);
});

/** The SDK's `ActiveSessionDetails`. */
const sessionDetailsForm = recordForm<ActiveSessionDetails>({
  pid: required(pidForm),
  user: required(textForm),
  database: required(textForm),
  applicationName: optional(textForm),
  clientAddr: optional(textForm),
  state: required(textForm),
  activity: optional(activityForm),
  query: required(textForm),
  sender: optional(statementSenderForm),
  queryStart: optional(dateForm),
  duration: required(textForm),
  durationMs: required(measureForm),
  waitEventType: optional(textForm),
  waitEvent: optional(textForm),
  blocked: optional(flagForm),
  terminable: optional(flagForm),
});

/** The SDK's `TableStats`. */
const tableStatsForm = recordForm<TableStats>({
  schemaName: required(textForm),
  tableName: required(textForm),
  rowCount: optional(countForm),
  liveRowCount: optional(countForm),
  deadRowCount: optional(countForm),
  tableSize: optional(textForm),
  tableSizeBytes: optional(countForm),
  indexSize: optional(textForm),
  indexSizeBytes: optional(countForm),
  totalSize: required(textForm),
  totalSizeBytes: required(countForm),
  lastVacuum: optional(dateForm),
  lastAnalyze: optional(dateForm),
  bloatRatio: optional(measureForm),
});

/** The SDK's `IndexStats`. */
const indexStatsForm = recordForm<IndexStats>({
  schemaName: required(textForm),
  tableName: required(textForm),
  indexName: required(textForm),
  indexType: optional(textForm),
  columns: required(closedListForm(textForm, ANSWER_LIST_MAX.columns)),
  isUnique: required(flagForm),
  isPrimary: required(flagForm),
  indexSize: required(textForm),
  indexSizeBytes: optional(countForm),
  scans: required(countForm),
  usageRatio: optional(measureForm),
});

/** The SDK's `StorageStats`. */
const storageStatsForm = recordForm<StorageStats>({
  name: required(textForm),
  location: optional(textForm),
  size: required(textForm),
  sizeBytes: required(countForm),
  usagePercent: optional(measureForm),
  walSize: optional(textForm),
  walSizeBytes: optional(countForm),
});

/** A panel answer: one form per panel, each keyed by its panel alone. */
type PanelForms = {
  readonly [P in MonitoringPanelRequest["panel"]]: Extract<MonitoringPanelAnswer, Record<P, unknown>>;
};

/** The form of an answer to a request whose panel is outside the vocabulary: refused at the top level, whatever it is. */
const unknownPanelForm: Form = (_value, pointer, out) => {
  refuse(out, pointer);
};

/**
 * The form of the answer to `request`: a closed record of the request's panel alone, holding that panel's member, the
 * slow queries and the sessions at most the request's `limit` long. A panel outside the vocabulary has no form, and an
 * answer to it is refused at the top level (`unknownPanelForm`).
 */
function panelAnswerForm(request: MonitoringPanelRequest): Form {
  switch (request.panel) {
    case "overview":
      return recordForm<PanelForms["overview"]>({ overview: required(overviewForm) });
    case "performance":
      return recordForm<PanelForms["performance"]>({ performance: required(performanceForm) });
    case "slowQueries":
      return recordForm<PanelForms["slowQueries"]>({
        slowQueries: required(closedListForm(slowQueryStatsForm, request.limit)),
      });
    case "activeSessions":
      return recordForm<PanelForms["activeSessions"]>({
        activeSessions: required(closedListForm(sessionDetailsForm, request.limit)),
      });
    case "tables":
      return recordForm<PanelForms["tables"]>({
        tables: required(closedListForm(tableStatsForm, ANSWER_LIST_MAX.tables)),
      });
    case "indexes":
      return recordForm<PanelForms["indexes"]>({
        indexes: required(closedListForm(indexStatsForm, ANSWER_LIST_MAX.indexes)),
      });
    case "storage":
      return recordForm<PanelForms["storage"]>({
        storage: required(closedListForm(storageStatsForm, ANSWER_LIST_MAX.storage)),
      });
    default:
      return unknownPanelForm;
  }
}

/**
 * `answer`, what a `monitoring.panel` call answered `request`, read against its panel's form: the
 * answer itself, typed as the SDK's `MonitoringPanelAnswer`, where nothing is refused, and its refusals as
 * `panel-answer-unreadable` otherwise: a plain record whose one key is the request's panel, another key named, holding
 * that panel's member closed over the SDK's monitoring types, every count a non-negative safe integer, every time,
 * ratio and rate a finite non-negative number, an overview metric's number any finite one, every date a valid `Date`,
 * and the slow queries and the sessions at most the request's `limit` long, a limit `checkMonitoringPanelRequest`
 * admitted before the call. An answer to a request whose panel is outside the vocabulary, which that check refuses
 * before any call, is refused at the top level. Never throws.
 */
export function checkPanelAnswer(request: MonitoringPanelRequest, answer: unknown): AnswerCheck<MonitoringPanelAnswer> {
  const out: Refusals = { rule: "panel-answer-unreadable", list: [] };
  panelAnswerForm(request)(answer, "", out);
  return checked(answer, out.list);
}

const poolStatsForm = recordForm<PoolStats>({
  total: required(countForm),
  idle: required(countForm),
  active: required(countForm),
  waiting: required(countForm),
  max: optional(countForm),
});

/**
 * `answer`, what a `monitoring.poolStats` call answered, read as the SDK's `PoolStats` closed, every member a count:
 * the answer itself, typed, where nothing is refused, and its refusals as `pool-stats-answer-unreadable` otherwise.
 * Never throws.
 */
export function checkPoolStatsAnswer(answer: unknown): AnswerCheck<PoolStats> {
  const out: Refusals = { rule: "pool-stats-answer-unreadable", list: [] };
  poolStatsForm(answer, "", out);
  return checked(answer, out.list);
}

const healthForm = recordForm<HealthInfo>({
  activeConnections: optional(countForm),
  databaseSize: required(textForm),
  cacheHitRatio: required(textForm),
  slowQueries: required(
    closedListForm(
      recordForm<SlowQuery>({ query: required(textForm), calls: required(countForm), avgTime: required(textForm) }),
      ANSWER_LIST_MAX.slowQueries,
    ),
  ),
  activeSessions: required(
    closedListForm(
      recordForm<ActiveSession>({
        pid: required(pidForm),
        user: required(textForm),
        database: required(textForm),
        state: required(textForm),
        query: required(textForm),
        duration: required(textForm),
      }),
      ANSWER_LIST_MAX.activeSessions,
    ),
  ),
  uptime: optional(textForm),
  description: optional(textForm),
  roundTripMs: optional(countForm),
});

/**
 * `answer`, what a `health` call answered, read as the SDK's `HealthInfo` closed, its slow queries and its sessions
 * closed too: the answer itself, typed, where nothing is refused, and its refusals as `health-answer-unreadable`
 * otherwise. Never throws.
 */
export function checkHealthAnswer(answer: unknown): AnswerCheck<HealthInfo> {
  const out: Refusals = { rule: "health-answer-unreadable", list: [] };
  healthForm(answer, "", out);
  return checked(answer, out.list);
}

/**
 * A maintenance run's row: a plain record, refused at its pointer otherwise, whose every own key is read in the row's
 * order. An accessor is refused at its pointer, a value `undefined` reads as absent, as the value codec leaves it out of
 * a record, a key outside `fields` is refused by name where the answer's fields were read, and a value the value codec
 * refuses (`encodeValue`, the codec's own definition of its domain) is refused at its pointer. The codec reads a cell's
 * nested records by their members, as it reads every value it writes.
 */
function rowForm(fields: ReadonlySet<string> | undefined): Form {
  return guarded((row, pointer, out) => {
    if (!isPlainRecord(row)) {
      refuse(out, pointer);
      return;
    }
    for (const key of Object.getOwnPropertyNames(row)) {
      const at = pointerTo(pointer, key);
      const read = readAt(row, key, at, out);
      if (read === undefined) continue;
      if (read.kind !== "data") {
        refuse(out, at);
        continue;
      }
      if (read.value === undefined) continue;
      if (fields !== undefined && !fields.has(key)) refuse(out, at, key);
      try {
        encodeValue(read.value);
      } catch {
        refuse(out, at);
      }
    }
  });
}

/**
 * `answer`, what a `maintenance.run` call answered, read as the SDK's `MaintenanceRunAnswer` closed: the answer itself,
 * typed, where nothing is refused, and its refusals as `maintenance-run-answer-unreadable` otherwise. Its members are
 * read in the answer's order, its rows last: rows with no fields are refused at `/fields`, unless the fields were
 * already refused there, behind an accessor, so a member is refused once, and each row is read (`rowForm`) against the
 * answer's fields where they were read whole as a list of text, since a key can be named outside them only then. Never
 * throws.
 */
export function checkMaintenanceRunAnswer(answer: unknown): AnswerCheck<MaintenanceRunAnswer> {
  const out: Refusals = { rule: "maintenance-run-answer-unreadable", list: [] };
  const read: { rows?: { value: unknown; pointer: string }; fields?: Set<string>; fieldsRead: boolean } = {
    fieldsRead: true,
  };
  recordForm<MaintenanceRunAnswer>({
    success: required(flagForm),
    executionTime: required(measureForm),
    message: required(textForm),
    rows: optional((value, pointer) => {
      read.rows = { value, pointer };
    }),
    fields: optional((value, pointer, into) => {
      const names = new Set<string>();
      const before = into.list.length;
      const field: Form = (name, at, inner) => {
        textForm(name, at, inner);
        if (typeof name === "string") names.add(name);
      };
      closedListForm(field, ANSWER_LIST_MAX.fields)(value, pointer, into);
      read.fields = names;
      read.fieldsRead = into.list.length === before;
    }),
  })(answer, "", out);
  if (read.rows !== undefined) {
    if (read.fields === undefined && !out.list.some((refusal) => refusal.pointer === "/fields")) refuse(out, "/fields");
    const fields = read.fieldsRead ? read.fields : undefined;
    closedListForm(rowForm(fields), ANSWER_LIST_MAX.rows)(read.rows.value, read.rows.pointer, out);
  }
  return checked(answer, out.list);
}

const previewForm = recordForm<MaintenancePreview>({
  summary: required(textForm),
  facts: required(
    closedListForm(
      recordForm<MaintenanceFact>({ label: required(textForm), value: required(textForm) }),
      ANSWER_LIST_MAX.facts,
    ),
  ),
  refusal: optional(textForm),
  note: optional(textForm),
});

/**
 * `answer`, what a `maintenance.preview` call answered, read as the SDK's `MaintenancePreview` closed, its facts closed
 * too: the answer itself, typed, where nothing is refused, and its refusals as `maintenance-preview-answer-unreadable`
 * otherwise. Never throws.
 */
export function checkMaintenancePreviewAnswer(answer: unknown): AnswerCheck<MaintenancePreview> {
  const out: Refusals = { rule: "maintenance-preview-answer-unreadable", list: [] };
  previewForm(answer, "", out);
  return checked(answer, out.list);
}

/** The two outcomes an end of scope answers. */
const OPEN_TRANSACTIONS = Object.freeze<Record<EndScopeAnswer["openTransaction"], true>>({
  none: true,
  "rolled-back": true,
});

/** The states a session can be in after a statement, a key per word, so a word added to them fails typecheck here. */
const SESSION_STATE_WORDS = Object.freeze<Record<SessionState, true>>({
  "in-transaction": true,
  "not-in-transaction": true,
  unknown: true,
});

const sourceEndForm = recordForm<SourceEnd>({
  rowCount: optional(countForm),
  warnings: optional(warningListForm),
  laterResults: optional(countForm),
  boundApplied: optional(statedForm),
  sessionState: optional(wordForm(SESSION_STATE_WORDS)),
});

/**
 * `answer`, what a result source answered to its close, read as nothing or as the SDK's `SourceEnd` closed, its counts
 * and its warnings held to what an execute answer's are, its bound true where it states one and its session state one of
 * `SESSION_STATES`: the answer itself, typed, where nothing is refused, and its refusals as `close-answer-unreadable`
 * otherwise. Never throws.
 */
export function checkSourceEnd(answer: unknown): AnswerCheck<SourceEnd | undefined> {
  const out: Refusals = { rule: "close-answer-unreadable", list: [] };
  if (answer !== undefined) sourceEndForm(answer, "", out);
  return checked(answer, out.list);
}

const cancelForm = recordForm<CancelAnswer>({ cancelled: required(flagForm) });

/**
 * `answer`, what a `console.cancel` call answered, read as the SDK's `CancelAnswer` closed, its `cancelled` a boolean:
 * the answer itself, typed, where nothing is refused, and its refusals as `cancel-answer-unreadable` otherwise. Never
 * throws.
 */
export function checkCancelAnswer(answer: unknown): AnswerCheck<CancelAnswer> {
  const out: Refusals = { rule: "cancel-answer-unreadable", list: [] };
  cancelForm(answer, "", out);
  return checked(answer, out.list);
}

const endScopeForm = recordForm<EndScopeAnswer>({ openTransaction: required(wordForm(OPEN_TRANSACTIONS)) });

/**
 * `answer`, what a `console.endScope` call answered, read as the SDK's `EndScopeAnswer` closed, its `openTransaction`
 * `none` or `rolled-back`: the answer itself, typed, where nothing is refused, and its refusals as
 * `end-scope-answer-unreadable` otherwise. Never throws.
 */
export function checkEndScopeAnswer(answer: unknown): AnswerCheck<EndScopeAnswer> {
  const out: Refusals = { rule: "end-scope-answer-unreadable", list: [] };
  endScopeForm(answer, "", out);
  return checked(answer, out.list);
}

/**
 * The most characters an opaque key scan cursor holds: 2^17, which is 128 KiB of ASCII on the wire, so a package can
 * refuse to write a cursor Studio would refuse. It can be raised later, never lowered.
 */
export const KEY_SCAN_OPAQUE_CURSOR_MAX_LENGTH = 131_072;

/**
 * The cursor spellings a key scan shape states, each one reading of a string. `decimal`: one or more ASCII digits.
 * `opaque`: 1 to `KEY_SCAN_OPAQUE_CURSOR_MAX_LENGTH` characters, each of `A-Z`, `a-z`, `0-9`, `_`, `-` and `:` (the
 * base64url alphabet and a field separator), its length read before its characters, which one anchored class reads.
 * Under both, `"0"` starts a walk and ends one.
 *
 * Studio reads an opaque cursor no further than this: it never parses, trims, normalises or re-encodes it, and the
 * cursor a page answers is sent back byte for byte as the next request's. It crosses the browser on the way, so the
 * package reads a returned cursor as untrusted input: it parses it itself, refuses one it did not write, takes the
 * walk's scope from the request's pattern on every page and never from the cursor, applies its own rules of which keys
 * it shows to every page whatever the cursor names, and never answers `"0"` for anything but the end of the walk.
 */
const KEY_SCAN_CURSORS: Readonly<Record<KeyScanShape["cursor"], (cursor: string) => boolean>> = Object.freeze({
  decimal: (cursor: string) => /^[0-9]+$/.test(cursor),
  opaque: (cursor: string) => cursor.length <= KEY_SCAN_OPAQUE_CURSOR_MAX_LENGTH && /^[A-Za-z0-9_:-]+$/.test(cursor),
});

/**
 * Whether `cursor` is a cursor in `shape`'s spelling (`KEY_SCAN_CURSORS`), the one reading of a key scan cursor that
 * `checkKeyScanRequest` and `checkKeyScanAnswer` share, and that a caller of the session reads to refuse a cursor in
 * its own words before the call.
 */
export function isKeyScanCursor(shape: KeyScanShape, cursor: unknown): cursor is string {
  return typeof cursor === "string" && KEY_SCAN_CURSORS[shape.cursor](cursor);
}

/** The most UTF-16 code units a key's descriptor holds: a short word for a cell, such as a type or a time left. */
const KEY_DESCRIPTOR_LIMIT = 64;

/** A control character, C0, DEL or C1, which no key descriptor holds. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** The scopes a key scan page's read outcome may name; complete is not one, since absence claims nothing. */
const READ_OUTCOME_SCOPES: Readonly<Record<NonNullable<KeyScanAnswer["readOutcome"]>["scope"], true>> = Object.freeze({
  incomplete: true,
  unknown: true,
});

/**
 * Every way `answer`, what an `objects.keyScan` call answered `request` under `shape`, the key scan shape of the
 * session's engine, is not readable, as `key-scan-answer-unreadable` at a pointer into the answer: a
 * closed record of the SDK's `KeyScanAnswer`; `keys` a list of at most the request's count, or under the shape's
 * `count: "hint"` at most `ANSWER_LIST_MAX.keys`, each filled, well-formed text no earlier key is, beginning with the
 * request's pattern where one was sent under the shape's `prefix` pattern (under `glob` the engine matched, and the
 * host does not hold a key to the pattern); `cursor` in the shape's spelling
 * (`isKeyScanCursor`); `types` a plain record whose every own key is an answered key and every value, an own data
 * property, filled, well-formed text of at most `KEY_DESCRIPTOR_LIMIT` code units holding no control character, any
 * refusal of it pointed at `/types`, never at a key, and its keys held to the answered ones only where every key was
 * read; `total` 0 under the shape's `none` and a count under `database` and `walk`; `clustered` an optional boolean
 * under `database`, and a member a page under any other total cannot have, refused by name; `skipped` a positive count and
 * a sentence; `readOutcome` a scope of `incomplete` or `unknown`, a sentence and at most `ANSWER_LIST_MAX.provenLoss`
 * sentences; and the UTF-8 bytes of every text read, keys, descriptors, folders and sentences, at most
 * `PAGE_MAX_BYTES`, refused at the answer. A page of a walk of keys has no `prefixes`, refused by name. A page of a
 * request that asks for a level is held to that level, with `p` the request's pattern or `""` and `s` the shape's
 * separator: each key also holds no `s` after `p` (a key equal to `p` is a folder marker); `prefixes` is a list of at
 * most the request's count, each well-formed text no earlier folder is, beginning with `p` and ending at the first `s`
 * found from the end of `p`; and keys and folders together are at most the request's count, refused at the answer. A
 * row may be both a key and a folder. A getter is refused, never called, an inherited property is never read, and no
 * refusal carries a value. A reading that throws is refused at the pointer being read, so this never throws.
 */
function keyScanAnswerRefusals(request: KeyScanRequest, shape: KeyScanShape, answer: unknown): readonly CallRefusal[] {
  const out: Refusals = { rule: "key-scan-answer-unreadable", list: [] };
  const answered = new Set<string>();
  const described: string[] = [];
  let bytes = 0;
  const measured = (text: string): void => {
    bytes += utf8Length(text);
  };
  const pattern = request.pattern ?? "";
  const level = request.level === true;
  const { separator } = shape;
  const prefixed = shape.pattern === "prefix";
  const keyForm: Form = (value, pointer, into) => {
    if (
      typeof value !== "string" ||
      value === "" ||
      !value.isWellFormed() ||
      (prefixed && !value.startsWith(pattern)) ||
      (level && value.slice(pattern.length).includes(separator)) ||
      answered.has(value)
    ) {
      refuse(into, pointer);
      return;
    }
    answered.add(value);
    measured(value);
  };
  const folders = new Set<string>();
  /** Whether `folder` ends at the first separator found from the end of the pattern, so it is one level deeper. */
  const oneLevelDeeper = (folder: string): boolean => {
    const first = folder.indexOf(separator, pattern.length);
    return first !== -1 && first === folder.length - separator.length;
  };
  const prefixForm: Form = (value, pointer, into) => {
    if (
      typeof value !== "string" ||
      !value.isWellFormed() ||
      !value.startsWith(pattern) ||
      !oneLevelDeeper(value) ||
      folders.has(value)
    ) {
      refuse(into, pointer);
      return;
    }
    folders.add(value);
    measured(value);
  };
  // Whether `types` was refused, so the later check of its keys against the answered keys refuses it once at most.
  let typesRefused = false;
  /** Whether `value` is a plain record of descriptors, each an own data property; a reading may throw. */
  const typesReadable = (value: unknown): boolean => {
    if (!isPlainRecord(value)) return false;
    let readable = true;
    for (const key of Object.getOwnPropertyNames(value)) {
      const read = readOwn(value, key);
      const descriptor = read.kind === "data" ? read.value : undefined;
      if (
        typeof descriptor !== "string" ||
        descriptor === "" ||
        descriptor.length > KEY_DESCRIPTOR_LIMIT ||
        !descriptor.isWellFormed() ||
        CONTROL_CHARACTER.test(descriptor)
      ) {
        readable = false;
        continue;
      }
      described.push(key);
      measured(key);
      measured(descriptor);
    }
    return readable;
  };
  const typesForm: Form = (value, pointer, into) => {
    let readable = false;
    try {
      readable = typesReadable(value);
    } catch {
      readable = false;
    }
    if (readable) return;
    typesRefused = true;
    refuse(into, pointer);
  };
  const measuredSentence: Form = (value, pointer, into) => {
    if (!isSentence(value)) refuse(into, pointer);
    else measured(value);
  };
  const members: AnswerShape<KeyScanAnswer> = {
    keys: required(listForm(keyForm, shape.count === "hint" ? ANSWER_LIST_MAX.keys : request.count, true)),
    prefixes: optional(listForm(prefixForm, request.count, true)),
    cursor: required((value, pointer, into) => {
      if (!isKeyScanCursor(shape, value)) refuse(into, pointer);
    }),
    types: required(typesForm),
    total: required(shape.totalScope === "none" ? exactlyForm(0) : countForm),
    clustered: optional(flagForm),
    skipped: optional(
      recordForm<NonNullable<KeyScanAnswer["skipped"]>>({
        count: required((value, pointer, into) => {
          if (!isCount(value) || value === 0) refuse(into, pointer);
        }),
        reason: required(measuredSentence),
      }),
    ),
    readOutcome: optional(
      recordForm<NonNullable<KeyScanAnswer["readOutcome"]>>({
        scope: required(wordForm(READ_OUTCOME_SCOPES)),
        endReason: required(measuredSentence),
        provenLoss: optional(listForm(measuredSentence, ANSWER_LIST_MAX.provenLoss, true)),
      }),
    ),
  };
  // A level page states its folders; a page of the walk of keys has none, so `prefixes` is a member it cannot have.
  // Only a total that counts the database is qualified by `clustered`, so a page under any other cannot have it.
  const { prefixes, clustered, ...keyPage } = members;
  const counted = shape.totalScope === "database" ? { ...keyPage, clustered } : keyPage;
  closedForm(level ? { ...counted, prefixes: required(prefixes.optional) } : counted, [])(answer, "", out);
  if (level && answered.size + folders.size > request.count) refuse(out, "");
  // A descriptor's key is held to the answered keys only where every key was read, since a refused key is not answered.
  const keysRead = !out.list.some(({ pointer }) => pointer === "/keys" || pointer.startsWith("/keys/"));
  if (keysRead && !typesRefused && described.some((key) => !answered.has(key))) refuse(out, "/types");
  if (bytes > PAGE_MAX_BYTES) refuse(out, "");
  return out.list;
}

/**
 * `answer`, what an `objects.keyScan` call answered `request` under `shape`, read against its request and the shape
 * (`keyScanAnswerRefusals`): the answer itself, typed as `KeyScanAnswer`, where nothing is refused, and the refusals
 * otherwise. Never throws.
 */
export function checkKeyScanAnswer(
  request: KeyScanRequest,
  shape: KeyScanShape,
  answer: unknown,
): AnswerCheck<KeyScanAnswer> {
  return checked(answer, keyScanAnswerRefusals(request, shape, answer));
}

/**
 * The bytes of a range of exactly `expected`, copied into `keep` as a plain `Uint8Array` over memory of its own. A value
 * that is no `Uint8Array` is refused at its pointer, and one of another count there with both counts, before anything
 * is copied: a detached buffer holds none, and a resizable one the bytes it holds now. The copy is counted too, since
 * another thread may grow a shared buffer between the two.
 */
function rangeForm(expected: number, keep: (bytes: Uint8Array) => void): Form {
  return (value, pointer, out) => {
    if (!isBytes(value)) {
      refuse(out, pointer);
      return;
    }
    let size = bytesLength(value);
    if (size === expected) {
      const copy = new Uint8Array(value);
      size = copy.length;
      if (size === expected) {
        keep(copy);
        return;
      }
    }
    out.list.push({ rule: out.rule, pointer, limit: expected, size });
  };
}

/**
 * A read answer's form: `changed`, exactly true, where it has one, the range's bytes otherwise, each handed to `keep` by
 * its key. A range no request may ask for has no answer, so any is refused.
 */
function contentReadForm(request: ContentReadRequest, keep: (key: string, value: unknown) => void): Form {
  const admitted = contentRequestFaults(request).length === 0;
  const none: Form = (_value, pointer, out) => refuse(out, pointer);
  const changedForm: Form = (value, pointer, out) => {
    exactlyForm(true)(value, pointer, out);
    keep("changed", value);
  };
  return chosenForm(
    [["changed", armOf<ContentChanged>({ changed: required(admitted ? changedForm : none) })]],
    armOf<ContentRange>({
      bytes: required(admitted ? rangeForm(contentRangeBytes(request), (bytes) => keep("bytes", bytes)) : none),
    }),
  );
}

/** A text of a stat answer: 1 to `max` UTF-16 code units. */
function contentTextForm(max: number): Form {
  return (value, pointer, out) => {
    if (!isContentText(value, max)) refuse(out, pointer);
  };
}

/**
 * `answer`, what an `objects.content` call answered `request`, read against the form of the request's action: the
 * check's own frozen record of the values it read, where nothing is refused, so nothing the package keeps a reference to
 * is read after it, and the refusals otherwise, each `content-answer-unreadable` at a pointer into the answer.
 *
 * A stat: exactly `unavailable`, a sentence read as a source part's (`sentenceForm`), where it has one; otherwise
 * exactly `size`, a count, `revision` and `fileName`, each a text within its `CONTENT_TEXT_MAX`, and `mediaType`, such a
 * text or null. A read: exactly `changed`, true, where it has one; otherwise exactly `bytes`, of the request's range (`contentRangeBytes`), no more and no less, since
 * the request carries the object's size and so says where its end may cut the range. The bytes are a plain copy: JavaScript
 * cannot freeze them, so they are the caller's alone rather than frozen. A getter is refused, never called, and no
 * refusal carries a value. Never throws.
 */
export function checkContentAnswer<R extends ContentRequest>(
  request: R,
  answer: unknown,
): AnswerCheck<ContentAnswerOf<R["action"]>> {
  const out: Refusals = { rule: "content-answer-unreadable", list: [] };
  const copy: Record<string, unknown> = {};
  const kept = (key: string, form: Form): RequiredMember =>
    required((value, pointer, into) => {
      form(value, pointer, into);
      copy[key] = value;
    });
  const form =
    request.action === "read"
      ? contentReadForm(request, (key, value) => {
          copy[key] = value;
        })
      : chosenForm(
          [["unavailable", armOf<ContentUnavailable>({ unavailable: kept("unavailable", sentenceForm) })]],
          armOf<ContentStated>({
            size: kept("size", countForm),
            revision: kept("revision", contentTextForm(CONTENT_TEXT_MAX.revision)),
            fileName: kept("fileName", contentTextForm(CONTENT_TEXT_MAX.fileName)),
            mediaType: kept("mediaType", (value, pointer, into) => {
              if (value !== null) contentTextForm(CONTENT_TEXT_MAX.mediaType)(value, pointer, into);
            }),
          }),
        );
  form(answer, "", out);
  return checked(Object.freeze(copy), out.list);
}

/** A sentence of an upload answer: a text within its `UPLOAD_TEXT_MAX` that is not blank. */
const uploadSentenceForm: Form = (value, pointer, out) => {
  if (!isUploadText(value, UPLOAD_TEXT_MAX.sentence) || value.trim() === "") refuse(out, pointer);
};

/** A text of an upload answer: 1 to `max` UTF-16 code units. */
function uploadTextForm(max: number): Form {
  return (value, pointer, out) => {
    if (!isUploadText(value, max)) refuse(out, pointer);
  };
}

/** The required member `key`, read as `form`, its value then kept in `copy`. */
function keptIn(copy: Record<string, unknown>, key: string, form: Form): RequiredMember {
  return required((value, pointer, out) => {
    form(value, pointer, out);
    copy[key] = value;
  });
}

/** What a look found there, null for nothing, kept in `copy` as a frozen record of its own. */
function uploadThereForm(copy: Record<string, unknown>): Form {
  return (value, pointer, out) => {
    if (value === null) {
      copy.there = null;
      return;
    }
    const there: Record<string, unknown> = {};
    recordForm<UploadThere>({
      size: keptIn(there, "size", countForm),
      revision: keptIn(there, "revision", uploadTextForm(UPLOAD_TEXT_MAX.revision)),
      replaced: keptIn(there, "replaced", uploadSentenceForm),
    })(value, pointer, out);
    copy.there = Object.freeze(there);
  };
}

/** The arm of an answer that says the target is not what its request expects: `changed`, exactly true. */
function uploadChangedArm(copy: Record<string, unknown>): readonly [string, Members] {
  return ["changed", armOf<UploadChanged>({ changed: keptIn(copy, "changed", exactlyForm(true)) })];
}

/**
 * What a write that put `put` bytes answers: `changed`; or `unconfirmed`, a sentence; or the size of the object, exactly
 * those bytes, another count
 * refused with both, and its notices, a closed list kept as a frozen list of its own. A request that states no count,
 * which no host sends, has no size to be done with.
 */
function uploadDoneForm(copy: Record<string, unknown>, put: number | undefined): Form {
  const notices: unknown[] = [];
  const size: Form = (value, pointer, out) => {
    if (put === undefined || !isCount(value)) refuse(out, pointer);
    else if (value !== put) out.list.push({ rule: out.rule, pointer, limit: put, size: value });
  };
  const notice: Form = (value, pointer, out) => {
    uploadSentenceForm(value, pointer, out);
    notices.push(value);
  };
  return chosenForm(
    [
      uploadChangedArm(copy),
      ["unconfirmed", armOf<UploadUnconfirmed>({ unconfirmed: keptIn(copy, "unconfirmed", uploadSentenceForm) })],
    ],
    armOf<UploadDone>({
      size: keptIn(copy, "size", size),
      notices: required((value, pointer, out) => {
        listForm(notice, UPLOAD_NOTICES_MAX, true)(value, pointer, out);
        copy.notices = Object.freeze(notices);
      }),
    }),
  );
}

/** The form of the answer to `request`, an upload request, by its action, its values kept in `copy`. */
function uploadAnswerForm(request: UploadRequest, copy: Record<string, unknown>): Form {
  switch (request.action) {
    case "look":
      return chosenForm(
        [["refused", armOf<UploadRefused>({ refused: keptIn(copy, "refused", uploadSentenceForm) })]],
        armOf<UploadLooked>({ there: required(uploadThereForm(copy)) }),
      );
    case "whole":
      return uploadDoneForm(copy, uploadBytesLength(request.bytes));
    case "begin":
      return chosenForm(
        [uploadChangedArm(copy)],
        armOf<UploadBegun>({ upload: keptIn(copy, "upload", uploadTextForm(UPLOAD_TEXT_MAX.upload)) }),
      );
    case "part":
      return recordForm<UploadPartAnswer>({
        receipt: keptIn(copy, "receipt", uploadTextForm(UPLOAD_TEXT_MAX.receipt)),
      });
    case "finish":
      return uploadDoneForm(copy, request.size);
    case "abort":
      return recordForm<UploadAborted>({ aborted: keptIn(copy, "aborted", exactlyForm(true)) });
  }
}

/** The rule an answer to each action is refused by, what its request may have done to the server all the same. */
const UPLOAD_ANSWER_RULES: Readonly<Record<UploadAction, UploadAnswerRule>> = Object.freeze({
  look: "upload-answer-unreadable",
  whole: "upload-write-answer-unreadable",
  begin: "upload-begin-answer-unreadable",
  part: "upload-answer-unreadable",
  finish: "upload-write-answer-unreadable",
  abort: "upload-answer-unreadable",
});

/**
 * `answer`, what an `objects.upload` call answered `request`, read against the form of the request's action: the check's
 * own frozen record of the values it read, frozen at every depth, where nothing is refused, so nothing the package keeps
 * a reference to is read after it, and the refusals otherwise, each at a pointer into the answer, by the rule
 * of the request's action: `upload-write-answer-unreadable` of a whole and a finish, `upload-begin-answer-unreadable` of
 * a begin and `upload-answer-unreadable` of the others.
 *
 * A look: exactly `refused`, a sentence, where it has one; otherwise exactly `there`, null or exactly a size, a revision
 * and a `replaced` sentence. A whole and a finish: exactly `changed`, true, where it has one; otherwise exactly
 * `unconfirmed`, a sentence, where it has one; otherwise exactly `size`,
 * the bytes the request put, no more and no less, and at most `UPLOAD_NOTICES_MAX` `notices`. A begin: exactly
 * `changed`, or exactly `upload`, a text. A part: exactly `receipt`, a text. An abort: exactly `aborted`, true. A getter
 * is refused, never called, and no refusal carries a value. Never throws.
 */
export function checkUploadAnswer<R extends UploadRequest>(
  request: R,
  answer: unknown,
): AnswerCheck<UploadAnswerOf<R["action"]>> {
  const out: Refusals = { rule: UPLOAD_ANSWER_RULES[request.action], list: [] };
  const copy: Record<string, unknown> = {};
  uploadAnswerForm(request, copy)(answer, "", out);
  return checked(Object.freeze(copy), out.list);
}

/**
 * The most columns an agent reading answers: room for a curated reading's own result, whose columns its package fixes,
 * far past the widest one written so far.
 */
export const AGENT_READING_COLUMNS_MAX = 256;

/** The kinds of an agent reading answer, the SDK's `AgentReadingAnswer` arms. */
const AGENT_READING_KINDS = Object.freeze<Record<AgentReadingAnswer["kind"], true>>({
  rows: true,
  refused: true,
  "over-ceiling": true,
});

/** An agent reading answer that holds more rows than its request's `maxRows`, as Studio reads one: frozen. */
const OVER_CEILING: Extract<AgentReadingAnswer, { kind: "over-ceiling" }> = Object.freeze({ kind: "over-ceiling" });

/**
 * An agent reading answer's columns, a closed list of at most `AGENT_READING_COLUMNS_MAX` (`listForm`), each the SDK's
 * `Column` closed: a name that is text, not empty and no earlier column's, refused at the name's pointer otherwise; a
 * type that is text; a vector shape read as `vectorShapeForm`. `counted` is told the list's length within its bound. A
 * fresh form for each answer, since it holds the names it has read.
 */
function readingColumnsForm(counted: (length: number) => void): Form {
  const seen = new Set<string>();
  const column = recordForm<Column>({
    name: required((value, pointer, out) => {
      if (typeof value !== "string" || value === "" || seen.has(value)) refuse(out, pointer);
      else seen.add(value);
    }),
    type: optional(textForm),
    vector: optional(vectorShapeForm),
  });
  return listForm(column, AGENT_READING_COLUMNS_MAX, true, counted);
}

/**
 * An agent reading answer's row: an own data array, refused at its pointer otherwise, of exactly `columns` cells, its
 * length read once and refused at the row where it is no count or another number, before any cell is read; then each
 * cell in order, a hole or an accessor refused at its index, and a value the value codec refuses (`encodeValue`, the
 * codec's own definition of its domain) refused there; and no own key but its indexes and `length`, any other refused
 * by name.
 */
function readingRowForm(columns: number): Form {
  return guarded((value, pointer, out) => {
    if (!Array.isArray(value)) {
      refuse(out, pointer);
      return;
    }
    const cells: readonly unknown[] = value;
    const length = lengthOf(cells, pointer, out);
    if (length === undefined) return;
    if (length !== columns) {
      refuse(out, pointer);
      return;
    }
    for (let index = 0; index < length; index++) {
      const at = pointerTo(pointer, index);
      const read = readAt(cells, String(index), at, out);
      if (read === undefined) continue;
      if (read.kind !== "data") {
        refuse(out, at);
        continue;
      }
      try {
        encodeValue(read.value);
      } catch {
        refuse(out, at);
      }
    }
    for (const key of Object.getOwnPropertyNames(cells)) {
      if (key !== "length" && !isIndexOf(key, length)) refuse(out, pointerTo(pointer, key), key);
    }
  });
}

/**
 * `answer`, what an `agent.reading` call answered for `request`, a request of the curated reading `reading`, read as
 * the SDK's `AgentReadingAnswer` closed, as `agent-reading-answer-unreadable` at a pointer into the answer: a plain
 * record, refused at the top level otherwise; its own data `kind` one of the three, refused at `/kind` otherwise, with
 * nothing more read; then the record closed over its arm's members. `refused`: a `code` one of the codes the reading's
 * refusals state, compared by equality so an inherited name is none, answered as the check's own frozen record of the
 * code and `refusal`, the reading's row for it, by reference, never as the package's object. `rows`: its columns (`readingColumnsForm`), and,
 * where they were read with no refusal, its rows, an own data array whose length is read once and refused at `/rows`
 * where it is no count; a length past the request's `maxRows` is no refusal but the reading's `over-ceiling`, answered
 * as Studio's own frozen copy before any row is read, so a package may answer more rows than asked and its rows are
 * never read; within it, each row in order (`readingRowForm`, one cell for each column), the first hole refused at its
 * index and ending the list, and no own key but its indexes and `length`. Otherwise the answer itself, by reference,
 * where nothing is refused, and its refusals where any is. Never throws.
 */
export function checkAgentReadingAnswer(
  reading: ComposedAgentCuratedReading,
  request: AgentReadingRequest,
  answer: unknown,
): AnswerCheck<DeclaredAgentReadingAnswer> {
  const out: Refusals = { rule: "agent-reading-answer-unreadable", list: [] };
  if (!isPlainRecord(answer)) {
    refuse(out, "");
    return checked(answer, out.list);
  }
  const kindRead = readAt(answer, "kind", "/kind", out);
  if (kindRead === undefined) return checked(answer, out.list);
  const kind = valueOf(kindRead);
  if (kindRead.kind !== "data" || typeof kind !== "string" || !Object.hasOwn(AGENT_READING_KINDS, kind)) {
    refuse(out, "/kind");
    return checked(answer, out.list);
  }
  if (kind === "over-ceiling") {
    recordForm<Extract<AgentReadingAnswer, { kind: "over-ceiling" }>>({ kind: required(exactlyForm(kind)) })(
      answer,
      "",
      out,
    );
    return checked(answer, out.list);
  }
  if (kind === "refused") {
    let declared: AgentReadingRefusal | undefined;
    recordForm<Extract<AgentReadingAnswer, { kind: "refused" }>>({
      kind: required(exactlyForm(kind)),
      code: required((value, pointer, into) => {
        declared = reading.refusals.find(({ code }) => code === value);
        if (declared === undefined) refuse(into, pointer);
      }),
    })(answer, "", out);
    if (out.list.length > 0 || declared === undefined) return checked(answer, out.list);
    return { kind: "read", answer: Object.freeze({ kind, code: declared.code, refusal: declared }) };
  }
  let columns: number | undefined;
  let rows: { readonly value: unknown } | undefined;
  recordForm<Extract<AgentReadingAnswer, { kind: "rows" }>>({
    kind: required(exactlyForm(kind)),
    columns: required(
      readingColumnsForm((length) => {
        columns = length;
      }),
    ),
    rows: required((value) => {
      rows = { value };
    }),
  })(answer, "", out);
  if (out.list.length > 0 || columns === undefined || rows === undefined) return checked(answer, out.list);
  if (!Array.isArray(rows.value)) {
    refuse(out, "/rows");
    return checked(answer, out.list);
  }
  const list: readonly unknown[] = rows.value;
  const length = lengthOf(list, "/rows", out);
  if (length === undefined) return checked(answer, out.list);
  if (length > request.maxRows) return { kind: "read", answer: OVER_CEILING };
  const row = readingRowForm(columns);
  for (let index = 0; index < length; index++) {
    const at = pointerTo("/rows", index);
    const read = readAt(list, String(index), at, out);
    if (read === undefined) continue;
    if (read.kind === "absent") {
      refuse(out, at);
      break;
    }
    if (read.kind === "data") row(read.value, at, out);
    else refuse(out, at);
  }
  for (const key of Object.getOwnPropertyNames(list)) {
    if (key !== "length" && !isIndexOf(key, length)) refuse(out, pointerTo("/rows", key), key);
  }
  return checked(answer, out.list);
}
