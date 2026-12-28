/**
 * What the host refuses of a call or of its answer, of a Test Connection check's answer, and of an agent reading's
 * request and answer.
 *
 * One vocabulary for every such refusal, each naming its rule and a JSON Pointer rooted at the thing it names, stated
 * beside each rule. No refusal and no sentence carries a value of a request, a refinement or a row: a sentence names
 * the rule, the quoted pointer, the field or key, and for a budget or a range the limit and the measured size where it is known, which are counts. Mapping a refusal onto Studio's error classes is
 * the host core's.
 */

/** Every rule a call refusal can name. */
export const CALL_REFUSAL_RULES = Object.freeze([
  /** A request field the session's execute does not honour; the pointer is into the request, `name` the field. */
  "request-field-not-honoured",
  /** A `scope` sent to a session that does not offer `console.endScope`; the pointer is into the request. */
  "request-scope-not-offered",
  /** A statement sent inside a transaction to a session that does not offer `console.transaction`; into the request. */
  "request-transaction-not-offered",
  /** A `scope` on a statement sent inside a transaction, which runs on the transaction's session; into the request. */
  "request-scope-in-transaction",
  /** A read-only execute sent to a session not opened under the read-only policy to be sent statements; into the request. */
  "request-read-only-not-opened",
  /** An execute without `readOnly` sent to a session opened under the read-only policy to be sent statements; into the request. */
  "request-read-only-missing",
  /** A maintenance operation the session's maintenance does not list; the pointer is into the request. */
  "request-operation-not-offered",
  /** A maintenance request field that names something sent empty; the pointer is into the request, `name` the field. */
  "request-field-empty",
  /** A maintenance run on a placement its operation's spec in the session's maintenance does not offer; into the request. */
  "request-placement-not-offered",
  /** A maintenance preview of an operation whose spec declares no preview on a row; the pointer is into the request. */
  "request-preview-not-offered",
  /** A monitoring panel the session's engine does not offer, or a request naming no panel; into the request. */
  "request-panel-not-offered",
  /**
   * A slow queries or active sessions panel request whose `limit` is not a whole number from 1 to its list's
   * `ANSWER_LIST_MAX` bound, or is absent or an accessor; the pointer is into the request, `name` the field.
   */
  "request-limit-out-of-range",
  /**
   * A container path the session's object model does not state: a parent deeper than its container levels, or a
   * container no path shape of its levels admits; the pointer is into the request.
   */
  "request-level-not-stated",
  /** An object kind the session's object model does not state; the pointer is into the request. */
  "request-kind-not-stated",
  /** An object kind the session's object model states without source, in a source request; into the request. */
  "request-source-not-stated",
  /**
   * An object kind the session's object model does not state accepts source edits, in an edit request; the pointer is
   * into the request.
   */
  "request-edit-not-stated",
  /** An object kind the session's object model states without content, in a content request; into the request. */
  "request-content-not-stated",
  /**
   * A version in a stat request of a kind the session's object model states with content but without
   * `hasContentVersions`, whose package would answer the object as it is now; the pointer is into the request, `name`
   * the field.
   */
  "request-content-version-not-stated",
  /**
   * A member of an object content request that is not what its action takes there: an action outside `CONTENT_ACTIONS`,
   * a version or a revision that is no text of 1 to its `CONTENT_TEXT_MAX`, a size or an offset that is no count, an
   * offset at or past the size, or a length that is no whole number from 1 to `CONTENT_CHUNK_MAX_BYTES`; the pointer is
   * into the request, `name` the field.
   */
  "request-content-value-refused",
  /** An object kind the session's object model states takes no upload, in an upload request; into the request. */
  "request-upload-not-stated",
  /**
   * An action of an upload in parts, any but `look` and `whole`, for a kind whose `maxBytes` fits one part, whose
   * package answers none; the pointer is into the request, `name` the field.
   */
  "request-upload-parts-not-stated",
  /**
   * A member of an object upload request that is not what its action takes there: an action outside `UPLOAD_ACTIONS`, an
   * `expected` of neither form, a text outside its `UPLOAD_TEXT_MAX`, bytes that are no `Uint8Array` of a fixed count or
   * of a count the action, the part or the kind does not take, a size one part holds or the kind does not take, a part
   * number past the last part of its size, receipts that are not one for each part of the size, or a key the action's
   * form does not state; the pointer is into the request,
   * `name` the field.
   */
  "request-upload-value-refused",
  /**
   * An object path deeper than the session's object model admits for its kind, in a source request: past the deepest
   * container path plus the object's name, plus its parent's for an attached kind; the pointer is into the request.
   */
  "request-path-not-admitted",
  /**
   * A key scan cursor that is not text in the spelling the session's engine's key scan shape states; the pointer is
   * into the request.
   */
  "request-cursor-unreadable",
  /**
   * A key scan request that asks for one level of the key space, as anything but `true` or of an engine whose key scan
   * shape does not state levels; the pointer is into the request.
   */
  "request-key-scan-level-not-stated",
  /**
   * A key scan request that names a numbered database, as anything but a non-negative safe integer or of an engine
   * whose key scan shape does not state `database`; the pointer is into the request.
   */
  "request-key-scan-database-not-stated",
  /**
   * An agent reading request that names a reading the session's engine's statement language does not state: not text,
   * or no stated reading's id; the pointer is into the request.
   */
  "request-reading-not-stated",
  /**
   * An agent reading request whose input has a key the reading states no field for; the pointer is into the request,
   * `name` the key.
   */
  "request-input-key-not-stated",
  /**
   * An agent reading request whose input is no plain record, or one of whose fields is missing where the reading
   * requires it, behind an accessor, or not a value of the field's kind within its bound; the pointer is into the
   * request.
   */
  "request-input-value-refused",
  /**
   * An agent reading request one of whose text fields holds a control character, a line or paragraph separator or a
   * bidi format character, which the reading's evidence event would store and the timeline's texts would show; the
   * pointer is into the request.
   */
  "request-input-character-refused",
  /**
   * An agent reading asked on a session not opened under the read-only policy to be sent statements, the one session
   * a reading runs on, since its input is the model's and reaches the engine; the pointer is into the request.
   */
  "request-reading-session-not-read-only",
  /** A facet the session's calls do not offer; the pointer is into the calls, `name` the facet's call name. */
  "facet-not-offered",
  /** A key a refinement cannot have; the pointer is into the refinement, `name` the key. */
  "refinement-key-unknown",
  /** A refinement value of the wrong type, an accessor or a repeated field; the pointer is into the refinement. */
  "refinement-unreadable",
  /** A refinement value that offers or honours more than the manifest declares; the pointer is into the refinement. */
  "refinement-widens",
  /**
   * A batch that is not a plain record of `rows` and `done`, both data, with nothing beside them but `newColumns` and
   * `nextRowBytes`, each as the SDK's `RowBatch` states it; the pointer is into the batch.
   */
  "batch-malformed",
  /** A batch of more rows than it was asked for; the pointer is `/rows`, with the limit and the count. */
  "batch-over-rows",
  /**
   * A batch of more than one row and more bytes than it was asked for; the pointer is `/rows`, with the limit, and the
   * batch's size when every row was measured within the page's limit.
   */
  "batch-over-bytes",
  /** A row that is not an array of one cell per column, the ones its batch adds among them; the pointer is the row's, into the batch. */
  "row-not-positional",
  /** A row larger than a whole page may hold; the pointer is the row's, with the page's bytes. */
  "row-over-page",
  /**
   * A batch of no row that says neither that the result is done nor the size of its next row, or that says that size
   * again; the pointer is the batch's own.
   */
  "batch-empty-not-done",
  /** A call whose deadline had passed when it was to start; the pointer is into the call's context. */
  "call-deadline-passed",
  /** A call whose signal had aborted when it was to start; the pointer is into the call's context. */
  "call-signal-aborted",
  /**
   * A session state a transaction call or a statement sent inside the transaction answered that the host cannot read:
   * missing, outside the vocabulary or an accessor, a `stateReported` that is no boolean or answers another action
   * than begin, a key a transaction answer cannot have (`name` the key), or no record at all; the pointer is into the
   * answer.
   */
  "transaction-answer-unreadable",
  /**
   * A member of an execute answer the host reads that is missing where the SDK requires it, an accessor, or not of the
   * SDK's type there: the result list, the first result's columns, a column's name (empty or repeated in its result
   * too), the first result's row count, the execution time, the warning list or one of its warnings, or a key a warning
   * cannot have (`name` the key); a list whose length is no count or that is longer than its `ANSWER_LIST_MAX` bound, a
   * list's first hole, or a value whose reading throws; the pointer is into the answer.
   */
  "execute-answer-unreadable",
  /**
   * What a result source answered to its close that the host cannot read: anything but nothing or the SDK's
   * `SourceEnd`, a key it or one of its warnings cannot have (`name` the key), a count that is none, a session state
   * outside `SESSION_STATES`, a member behind an accessor, a warning list longer than its `ANSWER_LIST_MAX` bound, or a
   * value whose reading throws; the pointer is into the answer.
   */
  "close-answer-unreadable",
  /**
   * A tree answer the host reads that is not its action's form: not a plain record, a member missing where the SDK
   * requires it or behind an accessor, a key the form cannot have, a list's key that is no index included (`name` the
   * key), a value not of the SDK's object tree types there, a list whose length is no count or that is longer than its
   * bound (its `ANSWER_LIST_MAX`, or a `describeMany` request's limit for its details), a list's first hole,
   * `needsConfiguration` with a `parent` or beside a container, or a value whose reading throws; the pointer is into the answer.
   */
  "tree-answer-unreadable",
  /**
   * A source answer the host reads that is not the SDK's closed source document: not a plain record, a member missing
   * or behind an accessor, a key its form cannot have (`name` the key), a path or kind other than the request's, no
   * part or more than `SOURCE_PART_LIMIT`, a part of none of its three forms, an empty text or sentence, a sentence
   * past `SOURCE_CHARACTER_LIMIT`, a part id an earlier part holds, a list whose length is no count, a list's first
   * hole, or a value whose reading throws; the pointer is into the answer.
   */
  "source-answer-unreadable",
  /**
   * A monitoring panel answer the host reads that is not its request's panel's form: not a plain record of the
   * request's panel alone, a member missing where the SDK requires it or behind an accessor, a key the form cannot
   * have, a list's key that is no index included (`name` the key), a value not of the SDK's type there, a list whose
   * length is no count or that is longer than its bound (its `ANSWER_LIST_MAX`, or the request's `limit` for the slow
   * queries and the sessions), a list's first hole, or a value whose reading throws; the pointer is into the answer.
   */
  "panel-answer-unreadable",
  /**
   * A pool statistics answer the host reads that is not the SDK's `PoolStats`: a member missing, behind an accessor or
   * not a count, a key the form cannot have (`name` the key), or a reading that throws; the pointer is into the answer.
   */
  "pool-stats-answer-unreadable",
  /**
   * A health answer the host reads that is not the SDK's `HealthInfo`: a member missing where the SDK requires it or
   * behind an accessor, a key the form cannot have, a list's key that is no index included (`name` the key), a value
   * not of the SDK's type there, a list whose length is no count or past its `ANSWER_LIST_MAX`, a list's first hole, or
   * a value whose reading throws; the pointer is into the answer.
   */
  "health-answer-unreadable",
  /**
   * A maintenance run answer the host reads that is not the SDK's `MaintenanceRunAnswer`: a member missing where the
   * SDK requires it or behind an accessor, a key the form cannot have (`name` the key), a value not of the SDK's type
   * there, rows without fields, a row key outside its fields (`name` the key), a row value outside the value codec's
   * domain, a list whose length is no count or past its `ANSWER_LIST_MAX`, a list's first hole, or a value whose
   * reading throws; the pointer is into the answer.
   */
  "maintenance-run-answer-unreadable",
  /**
   * A maintenance preview answer the host reads that is not the SDK's `MaintenancePreview`: a member missing where the
   * SDK requires it or behind an accessor, a key the form cannot have (`name` the key), a value not of the SDK's type
   * there, a list whose length is no count or past its `ANSWER_LIST_MAX`, a list's first hole, or a value whose
   * reading throws; the pointer is into the answer.
   */
  "maintenance-preview-answer-unreadable",
  /**
   * A cancel answer the host reads that is not a plain record of one own data member, `cancelled`, a boolean: missing,
   * behind an accessor, not a boolean, or beside a key the answer cannot have (`name` the key), or a reading that
   * throws; the pointer is into the answer.
   */
  "cancel-answer-unreadable",
  /**
   * An end of scope answer the host reads that is not a plain record of one own data member, `openTransaction`, `none`
   * or `rolled-back`: missing, behind an accessor, outside that vocabulary, or beside a key the answer cannot have
   * (`name` the key), or a reading that throws; the pointer is into the answer.
   */
  "end-scope-answer-unreadable",
  /**
   * A read-only execute answer of a session whose engine's declaration states `safeguards.metadataOnly`
   * that is not one stated operation's answer: no first result (the pointer `/results`), a first result whose column
   * names are not one stated operation's columns in order (`/results/0/columns`), or a page cell that is a hole, an
   * accessor, or neither null nor of its column's kind (`/rows/<row>/<column>`, `name` the declared column); the
   * pointer is into the answer, and the whole answer is withheld.
   */
  "metadata-only-answer-unreadable",
  /**
   * A key scan page the host reads that is not the SDK's `KeyScanAnswer` for its request and the engine's key scan
   * shape: not a plain record, a member missing or behind an accessor, a key the form cannot have (`name` the key), a
   * key repeated, empty, ill-formed, outside the request's pattern or past its count, a level page's key or folder
   * outside its level or repeated, its keys and folders together past its count, a cursor outside the shape's
   * spelling, a descriptor that is no short word of an answered key (pointed at `/types`, never at a key), a total
   * other than the shape's, a skipped count that is no positive count, an empty sentence, a list past its bound, the
   * page's text past `PAGE_MAX_BYTES` (pointed at the page), or a value whose reading throws; the pointer is into the
   * answer.
   */
  "key-scan-answer-unreadable",
  /**
   * An object edit answer the host reads that is not the SDK's form for its request's action: not a plain record, a
   * member missing or behind an accessor, a key its arm cannot have (`name` the key), a discriminant outside its closed
   * list, a value not of the SDK's type there, an empty sentence or one-line datum, or one holding a control, separator
   * or format character, a step whose segments do not render the request's text into the step's text, a unit past
   * `EDIT_PLAN_EXECUTABLE_LIMIT`, a preimage past `EDIT_CHARACTER_LIMIT` or cut, a current text past it, an empty
   * `lost`, a list whose length is no count or past its bound, a list's first hole, or a value whose reading throws; the
   * pointer is into the answer.
   */
  "edit-answer-unreadable",
  /**
   * An object content answer the host reads that is not the SDK's form for its request's action: not a plain record, a
   * member missing or behind an accessor, a key the form cannot have (`name` the key), a size that is no count, a
   * revision, file name or media type that is no text of 1 to its `CONTENT_TEXT_MAX`, an `unavailable` that is no
   * sentence, a `changed` that is not true, bytes that are no `Uint8Array`, an answer to a range no request may ask for,
   * members of two of the forms, or a value whose reading throws; or bytes of another count than the
   * request's range of the object, with that count as the limit and theirs as the size; the pointer is into the answer.
   */
  "content-answer-unreadable",
  /**
   * An object upload answer the host reads, a look's, a part's or an abort's, that is not the SDK's form for its
   * request's action: not a plain record, a
   * member missing or behind an accessor, a key the form cannot have (`name` the key), a text or a sentence outside its
   * `UPLOAD_TEXT_MAX`, a size that is no count, an `aborted` that is not true, members of two of the forms, or a value
   * whose reading throws; the pointer is into the answer.
   */
  "upload-answer-unreadable",
  /**
   * An answer to a write that makes the object, a whole's or a finish's, that is not the SDK's form for it, refused as
   * `upload-answer-unreadable` is, or for more than `UPLOAD_NOTICES_MAX` notices, or a stored size of another count than
   * the bytes its request put, with that count as the limit and the answer's as the size. The write was sent, so the
   * object may be stored all the same, which its sentence says; the pointer is into the answer.
   */
  "upload-write-answer-unreadable",
  /**
   * An answer to a begin that is not the SDK's form for it, refused as `upload-answer-unreadable` is. The begin was
   * sent, so an upload may have been left open, which its sentence says; the pointer is into the answer.
   */
  "upload-begin-answer-unreadable",
  /**
   * An open answer's `cautions` the host reads that are not the cautions the engine's declaration states:
   * no own data list, or one longer than the declared cautions (the pointer `/cautions`); an item that is a hole, an
   * accessor or no plain record, a key other than `id` and `values` (`name` the key), an `id` that is missing, an
   * accessor, no text, no declared caution's or one an earlier item named; `values` where the caution declares none,
   * or missing or no plain record where it declares some, a key it does not declare (`name` the key), or a declared
   * value that is missing, an accessor or not an integer from 0 to 2^31 - 1; the pointer is into the open answer.
   */
  "open-answer-unreadable",
  /**
   * A Test Connection check answer the host reads that is not the SDK's `TestConnectionCheckAnswer` within its bounds:
   * not a plain record of exactly `cautions` (`name` a key it cannot have), `cautions` missing, behind an accessor or no
   * own data list, a list whose length is no count or past `CHECK_CAUTIONS_MAX`, a list's first hole, an item that is
   * behind an accessor or no plain record, a key a caution cannot have (`name` the key), a `text` that is missing,
   * behind an accessor, no text, empty, past `CHECK_CAUTION_TEXT_MAX` or holding an excluded character, an `id` that is
   * behind an accessor or not in a declared caution id's form, or a value whose reading throws; the pointer is into the
   * answer.
   */
  "test-connection-answer-unreadable",
  /**
   * An agent reading answer the host reads that is not one of the SDK's `AgentReadingAnswer` forms for the reading and
   * its request: no plain record, a `kind` that is missing, behind an accessor or none of the three, a key its form
   * cannot have (`name` the key), a `code` that is not one the reading's refusals state, columns that are no own data
   * list, a list longer than `AGENT_READING_COLUMNS_MAX`, a column whose name is missing, empty or an earlier column's,
   * rows that are no own data list, a row that is no list of one cell for each column, a cell outside the value
   * codec's domain, a list's first hole, or a value whose reading throws; the pointer is into the answer. Rows past the
   * request's `maxRows` are not refused: they read as `over-ceiling`.
   */
  "agent-reading-answer-unreadable",
] as const);

export type CallRefusalRule = (typeof CALL_REFUSAL_RULES)[number];

/** One way a call, or what it answered, is refused. */
export interface CallRefusal {
  readonly rule: CallRefusalRule;
  /** A JSON Pointer into the thing the rule names; the empty string is that thing itself. */
  readonly pointer: string;
  /**
   * The request field, for a field not honoured, sent empty, out of range or not what its request takes, the facet's call name, for a facet not
   * offered, or the key, for a key a refinement, a transaction answer, an execute answer's warning, a result's close, a tree answer, a
   * source answer, a monitoring panel, pool statistics, health, maintenance run, maintenance preview, cancel or end of
   * scope answer, a key scan page, an object edit answer, an object content or upload answer, a Test Connection check answer, an agent reading answer, or a
   * maintenance run's row cannot have, or the input key, for an agent reading request's input key no field states, or
   * the declared column, for a metadata-only answer's cell.
   */
  readonly name?: string;
  /** For a budget, a range of an object's content or an upload's size, what was asked for: a count of rows or of bytes. */
  readonly limit?: number;
  /** For a budget, a range or an upload's size, what was measured, in the same unit as `limit`. */
  readonly size?: number;
}

/*
 * How a host reads a call refusal: as data, never as a class or a name.
 *
 * A package bundles its own copy of this SDK into its artifact, so a `CallRefusalError` its code throws is an instance
 * of the package's copy of the class, and no `instanceof` of the host's copy reads it. As `providerError` does with
 * `PROVIDER_ERROR_KEY`, the class brands each instance with a frozen record of its refusals under a key from the
 * runtime's global symbol registry (`Symbol.for`), which every copy of this module looks up to the same symbol, and
 * `callRefusalRecord` reads that record from any thrown value.
 */

/** The key of a call refusal's record: one symbol in the global registry, whichever copy of the SDK asks for it. */
export const CALL_REFUSAL_KEY: unique symbol = Symbol.for("libredb.call-refusal");

/**
 * The record a `CallRefusalError` carries under `CALL_REFUSAL_KEY`: its refusals, each a fresh plain object with only
 * the members it states, the record, the list and each refusal frozen. A refused call's cause stays the error's own
 * `cause`.
 */
export interface CallRefusalRecord {
  readonly refusals: readonly CallRefusal[];
}

const REFUSAL_MEMBERS: readonly string[] = ["rule", "pointer", "name", "limit", "size"];
const RULES: readonly unknown[] = CALL_REFUSAL_RULES;

/** A refusal of a call refusal record naming `member`, never its value or a key the record holds. */
function recordRefused(member: string, rule: string): TypeError {
  return new TypeError(`The call refusal record${member === "" ? "" : `'s ${member}`} ${rule}.`);
}

/** Whether `value` is a plain object: its prototype `Object.prototype` or null, and no array. */
function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The value of `object`'s own data property `key`, or `undefined` where it has none; an accessor is refused as
 * `member`, and no getter runs.
 */
function ownData(object: object, key: PropertyKey, member: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) throw recordRefused(member, "is an accessor");
  return descriptor.value;
}

/** A fresh frozen refusal holding the members `value` states, read as the record's refusal at `member`. */
function readRefusal(value: unknown, member: string): CallRefusal {
  if (!isPlainObject(value)) throw recordRefused(member, "is not a plain object");
  if (Reflect.ownKeys(value).some((key) => typeof key !== "string" || !REFUSAL_MEMBERS.includes(key))) {
    throw recordRefused(member, "holds a member other than rule, pointer, name, limit and size");
  }
  const rule = ownData(value, "rule", `${member}.rule`);
  const pointer = ownData(value, "pointer", `${member}.pointer`);
  const name = ownData(value, "name", `${member}.name`);
  const limit = ownData(value, "limit", `${member}.limit`);
  const size = ownData(value, "size", `${member}.size`);
  if (!isCallRefusalRule(rule)) throw recordRefused(`${member}.rule`, "is not one of CALL_REFUSAL_RULES");
  if (typeof pointer !== "string") throw recordRefused(`${member}.pointer`, "is not a string");
  if (name !== undefined && typeof name !== "string") throw recordRefused(`${member}.name`, "is not a string");
  if (limit !== undefined && typeof limit !== "number") throw recordRefused(`${member}.limit`, "is not a number");
  if (size !== undefined && typeof size !== "number") throw recordRefused(`${member}.size`, "is not a number");
  return Object.freeze({
    rule,
    pointer,
    ...(name === undefined ? {} : { name }),
    ...(limit === undefined ? {} : { limit }),
    ...(size === undefined ? {} : { size }),
  });
}

/** Whether `value` is one of `CALL_REFUSAL_RULES`. */
function isCallRefusalRule(value: unknown): value is CallRefusalRule {
  return RULES.includes(value);
}

/** A fresh frozen record of `refusals`, each refusal read as `readRefusal` reads it. */
function readRefusals(refusals: unknown): CallRefusalRecord {
  if (!Array.isArray(refusals)) throw recordRefused("refusals", "is not an array");
  const read: CallRefusal[] = [];
  for (let index = 0; index < refusals.length; index += 1) {
    const member = `refusals[${index}]`;
    if (!Object.hasOwn(refusals, index)) throw recordRefused(member, "is missing");
    read.push(readRefusal(ownData(refusals, String(index), member), member));
  }
  return Object.freeze({ refusals: Object.freeze(read) });
}

/**
 * The record `value` carries under `CALL_REFUSAL_KEY`, read fresh and frozen, or null for a value that carries none:
 * no object, or an object without that own property, whatever its name. Only own data properties are read, so no
 * getter runs; a host that may be handed a proxy refuses it before this call, since a proxy's traps run on any read.
 *
 * @throws {TypeError} Naming the member, never its value or a key the record holds, for a record behind an accessor,
 * a record that is not a plain object or holds a member other than `refusals`, refusals that are no array, and a
 * refusal that is missing, behind an accessor, not a plain object, holds a member other than `rule`, `pointer`,
 * `name`, `limit` and `size`, or whose `rule` is not one of `CALL_REFUSAL_RULES`, whose `pointer` is not a string,
 * whose `name` is stated and not a string, or whose `limit` or `size` is stated and not a number.
 */
export function callRefusalRecord(value: unknown): CallRefusalRecord | null {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return null;
  if (Object.getOwnPropertyDescriptor(value, CALL_REFUSAL_KEY) === undefined) return null;
  const record = ownData(value, CALL_REFUSAL_KEY, "");
  if (!isPlainObject(record)) throw recordRefused("", "is not a plain object");
  if (Reflect.ownKeys(record).some((key) => key !== "refusals")) {
    throw recordRefused("", "holds a member other than refusals");
  }
  return readRefusals(ownData(record, "refusals", "refusals"));
}

/**
 * Thrown with every refusal of one call, its message their sentences. A call refused because its signal aborted
 * carries the signal's reason as `options.cause`, never in a refusal or the message.
 *
 * Each instance carries its `CallRefusalRecord` under `CALL_REFUSAL_KEY`, an own property that is not enumerable,
 * writable or configurable, so a host reads it with `callRefusalRecord` whichever copy of the SDK threw it.
 *
 * @throws {TypeError} As `callRefusalRecord` refuses a record, for a refusal that is not one.
 */
export class CallRefusalError extends Error {
  readonly refusals: readonly CallRefusal[];
  declare readonly [CALL_REFUSAL_KEY]: CallRefusalRecord;

  constructor(refusals: readonly CallRefusal[], options?: ErrorOptions) {
    const record = readRefusals(refusals);
    super(refusals.map(callRefusalSentence).join(" "), options);
    this.name = "CallRefusalError";
    this.refusals = Object.freeze([...refusals]);
    Object.defineProperty(this, CALL_REFUSAL_KEY, {
      value: record,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
}

/** `value` of `unit`, or an unstated number of them. */
function count(value: number | undefined, unit: string): string {
  return value === undefined ? `an unstated number of ${unit}` : `${value} ${unit}`;
}

/**
 * A refusal in one sentence for people, naming where it is, quoted as a JSON string, and the field or key it names,
 * so the sentence stays one line; never a value of the request or the refinement.
 */
export function callRefusalSentence(refusal: CallRefusal): string {
  const at = refusal.pointer === "" ? "the top level" : JSON.stringify(refusal.pointer);
  const name = JSON.stringify(refusal.name ?? "");
  switch (refusal.rule) {
    case "request-field-not-honoured":
      return `The request carries the field ${name} at ${at}, which the session's execute does not honour, so the call was not made.`;
    case "request-scope-not-offered":
      return `The request carries a scope at ${at}, and the session does not offer console.endScope, so the call was not made.`;
    case "request-transaction-not-offered":
      return `The request is sent inside a transaction at ${at}, and the session does not offer console.transaction, so the call was not made.`;
    case "request-scope-in-transaction":
      return `The request carries a scope at ${at} on a statement sent inside a transaction, which runs on the transaction's own session, so the call was not made.`;
    case "request-read-only-not-opened":
      return `The request carries a read-only execute at ${at}, and the session was not opened under the read-only policy to be sent statements, so the call was not made.`;
    case "request-read-only-missing":
      return `The request carries no read-only execute at ${at}, and the session was opened under the read-only policy to be sent statements, which takes no other execute, so the call was not made.`;
    case "request-operation-not-offered":
      return `The request names at ${at} an operation the session's maintenance does not list, so the call was not made.`;
    case "request-field-empty":
      return `The request carries the field ${name} at ${at} empty, so it names nothing and the call was not made.`;
    case "request-placement-not-offered":
      return `The request asks at ${at} for a placement the operation's spec in the session's maintenance does not offer, so the call was not made.`;
    case "request-preview-not-offered":
      return `The request at ${at} names an operation whose spec in the session's maintenance declares no preview on a row, so the call was not made.`;
    case "request-panel-not-offered":
      return `The request names at ${at} a monitoring panel the session's engine does not offer, so the call was not made.`;
    case "request-limit-out-of-range":
      return `The request carries the field ${name} at ${at} that is not a whole number from 1 to the bound of the list it limits, so the call was not made.`;
    case "request-level-not-stated":
      return `The request names at ${at} a container path whose levels the engine's object model does not state, so the call was not made.`;
    case "request-kind-not-stated":
      return `The request names at ${at} an object kind the engine's object model does not state, so the call was not made.`;
    case "request-source-not-stated":
      return `The request names at ${at} an object kind whose source the engine's object model does not state, so the call was not made.`;
    case "request-edit-not-stated":
      return `The request names at ${at} an object kind the engine's object model does not state accepts source edits, so the call was not made.`;
    case "request-content-not-stated":
      return `The request names at ${at} an object kind whose content the engine's object model does not state, so the call was not made.`;
    case "request-content-version-not-stated":
      return `The request carries the field ${name} at ${at} for an object kind whose older versions the engine's object model does not state it reads, so the call was not made.`;
    case "request-content-value-refused":
      return `The request carries the field ${name} at ${at} that is missing or outside what an object content request takes there, so the call was not made.`;
    case "request-upload-not-stated":
      return `The request names at ${at} an object kind the engine's object model does not state takes an upload, so the call was not made.`;
    case "request-upload-parts-not-stated":
      return `The request names at ${at} an action of an upload in parts for an object kind whose largest file fits one part, so the call was not made.`;
    case "request-upload-value-refused":
      return `The request carries the field ${name} at ${at} that is missing or outside what an object upload request takes there, so the call was not made.`;
    case "request-path-not-admitted":
      return `The request names at ${at} an object path deeper than the engine's object model admits for its kind, so the call was not made.`;
    case "request-cursor-unreadable":
      return `The request carries at ${at} a cursor that is not in the spelling the engine's key scan shape states, so the call was not made.`;
    case "request-key-scan-level-not-stated":
      return `The request asks at ${at} for one level of the key space, which the engine's key scan shape does not state, so the call was not made.`;
    case "request-key-scan-database-not-stated":
      return `The request names at ${at} a numbered database, which the engine's key scan shape does not state or which is not a non-negative whole number, so the call was not made.`;
    case "request-reading-not-stated":
      return `The request names at ${at} a curated reading the session's engine's statement language does not state, so the call was not made.`;
    case "request-input-key-not-stated":
      return `The request's input carries the key ${name} at ${at}, for which the reading states no field, so the call was not made.`;
    case "request-input-value-refused":
      return `The request's input at ${at} is missing where the reading requires it, an accessor, or not a value of the kind and the bound the reading states for it, so the call was not made.`;
    case "request-input-character-refused":
      return `The request's input at ${at} holds a control character, a line or paragraph separator or a bidi format character, which a reading's text field takes none of, so the call was not made.`;
    case "request-reading-session-not-read-only":
      return `The request at ${at} asks for an agent reading on a session not opened under the read-only policy to be sent statements, so the call was not made.`;
    case "facet-not-offered":
      return `The session does not offer the facet ${name} at ${at}, so the call was not made.`;
    case "refinement-key-unknown":
      return `The refinement open answered has the key ${name} at ${at}, which a refinement cannot have.`;
    case "refinement-unreadable":
      return `The refinement value at ${at} is an accessor, repeats an earlier item, or is not of the type the provider contract defines there.`;
    case "refinement-widens":
      return `The refinement value at ${at} offers or honours more than the manifest declares, and a refinement only narrows it.`;
    case "batch-malformed":
      return `The batch a result source answered is not, at ${at}, the record the provider contract defines: rows, an array, and done, a boolean, and beside them at most newColumns and nextRowBytes, each a data property.`;
    case "batch-over-rows":
      return `The batch a result source answered holds ${count(refusal.size, "rows")} at ${at}, over its limit of ${count(refusal.limit, "rows")}.`;
    case "batch-over-bytes":
      return `The batch a result source answered holds ${count(refusal.size, "bytes")} of rows at ${at}, in more than one row, over its limit of ${count(refusal.limit, "bytes")}.`;
    case "row-not-positional":
      return `The row at ${at} of a batch is not an array with one cell for each column of its result.`;
    case "row-over-page":
      return `The row at ${at} of a batch is ${count(refusal.size, "bytes")}, over a whole page's limit of ${count(refusal.limit, "bytes")}, so no page can hold it.`;
    case "batch-empty-not-done":
      return `The batch a result source answered at ${at} holds no row and does not say the result is done, nor for the first time how large the next row is, so it is not pulled again.`;
    case "call-deadline-passed":
      return `The call's deadline at ${at} had passed when the call was to start, so the provider was not called.`;
    case "call-signal-aborted":
      return `The call's signal at ${at} had aborted when the call was to start, so the provider was not called.`;
    case "transaction-answer-unreadable":
      return refusal.name === undefined
        ? `The transaction answer value at ${at} is missing, an accessor, or not what the provider contract defines there for the call's action, so no session state was read from it.`
        : `The transaction answer has the key ${name} at ${at}, which a transaction answer cannot have, so no session state was read from it.`;
    case "execute-answer-unreadable":
      return refusal.name === undefined
        ? `The execute answer value at ${at} is missing, an accessor, or not of the type the provider contract defines there, so Studio did not read it.`
        : `The execute answer has the key ${name} at ${at}, which a warning cannot have, so Studio did not read it.`;
    case "close-answer-unreadable":
      return answerSentence("answer to a result's close", "", at, refusal.name === undefined ? undefined : name);
    case "tree-answer-unreadable":
      return refusal.name === undefined
        ? `The tree answer value at ${at} is missing, an accessor, or not what the provider contract allows there for the request, so Studio did not read it.`
        : `The tree answer has the key ${name} at ${at}, which the provider contract does not define there, so Studio did not read it.`;
    case "source-answer-unreadable":
      return refusal.name === undefined
        ? `The source answer value at ${at} is missing, an accessor, empty, longer than the SDK's bound, or not what the provider contract allows there for the request, so Studio did not read it.`
        : `The source answer has the key ${name} at ${at}, which the provider contract does not define there, so Studio did not read it.`;
    case "panel-answer-unreadable":
      return answerSentence(
        "monitoring panel answer",
        " for the request",
        at,
        refusal.name === undefined ? undefined : name,
      );
    case "pool-stats-answer-unreadable":
      return answerSentence("pool statistics answer", "", at, refusal.name === undefined ? undefined : name);
    case "health-answer-unreadable":
      return answerSentence("health answer", "", at, refusal.name === undefined ? undefined : name);
    case "maintenance-run-answer-unreadable":
      return answerSentence(
        "maintenance run answer",
        " for the request",
        at,
        refusal.name === undefined ? undefined : name,
      );
    case "maintenance-preview-answer-unreadable":
      return answerSentence(
        "maintenance preview answer",
        " for the request",
        at,
        refusal.name === undefined ? undefined : name,
      );
    case "cancel-answer-unreadable":
      return answerSentence("cancel answer", "", at, refusal.name === undefined ? undefined : name);
    case "end-scope-answer-unreadable":
      return answerSentence("end of scope answer", "", at, refusal.name === undefined ? undefined : name);
    case "metadata-only-answer-unreadable":
      return refusal.name === undefined
        ? `The metadata-only answer at ${at} does not hold the columns of one operation the engine's declaration states, in order, so Studio withheld the whole answer.`
        : `The metadata-only answer value at ${at} is not what the engine's declaration states for its column ${name}, so Studio withheld the whole answer.`;
    case "key-scan-answer-unreadable":
      return answerSentence(
        "key scan page",
        " for the request and the engine's key scan shape",
        at,
        refusal.name === undefined ? undefined : name,
      );
    case "edit-answer-unreadable":
      return answerSentence(
        "object edit answer",
        " for the request",
        at,
        refusal.name === undefined ? undefined : name,
      );
    case "content-answer-unreadable":
      return refusal.limit === undefined
        ? answerSentence("object content answer", " for the request", at, refusal.name === undefined ? undefined : name)
        : `The object content answer holds ${count(refusal.size, "bytes")} at ${at}, where the request's range of the object is ${count(refusal.limit, "bytes")}, so Studio did not read it.`;
    case "upload-answer-unreadable":
      return answerSentence(
        "object upload answer",
        " for the request",
        at,
        refusal.name === undefined ? undefined : name,
      );
    case "upload-begin-answer-unreadable":
      return andMore(
        answerSentence("object upload answer", " for the request", at, refusal.name === undefined ? undefined : name),
        "the server may have carried the request out all the same and left an upload open, so look at what is there before you try again",
      );
    case "upload-write-answer-unreadable":
      return refusal.limit === undefined
        ? andMore(
            answerSentence(
              "object upload answer",
              " for the request",
              at,
              refusal.name === undefined ? undefined : name,
            ),
            "the server may have stored the object all the same, so look at what is there before you try again",
          )
        : `The object upload answer states ${count(refusal.size, "bytes")} at ${at}, where the request put ${count(refusal.limit, "bytes")}, so Studio did not read it, though the package answered that the object was written.`;
    case "open-answer-unreadable":
      return refusal.name === undefined
        ? `The open answer value at ${at} is missing, an accessor, or not a caution or a value the engine's declaration states there, so Test Connection shows that its checks did not finish.`
        : `The open answer has the key ${name} at ${at}, which the engine's declaration does not state there, so Test Connection shows that its checks did not finish.`;
    case "test-connection-answer-unreadable":
      return answerSentence("Test Connection check answer", "", at, refusal.name === undefined ? undefined : name);
    case "agent-reading-answer-unreadable":
      return answerSentence(
        "agent reading answer",
        " for the reading and its request",
        at,
        refusal.name === undefined ? undefined : name,
      );
  }
}

/** `sentence`, its full stop replaced by a semicolon and `clause`, so a refusal stays one sentence. */
function andMore(sentence: string, clause: string): string {
  return `${sentence.slice(0, -1)}; ${clause}.`;
}

/**
 * The sentence of a refusal of `answer`, a result's close, monitoring, health, maintenance, cancel, end of scope, Test
 * Connection check or agent reading answer, at `at`: the key `name`, quoted,
 * which the provider contract does not define there, where one is given, and otherwise a value that is missing, an
 * accessor, or not what the contract allows there, `forRequest` naming the request where the call has one.
 */
function answerSentence(answer: string, forRequest: string, at: string, name: string | undefined): string {
  return name === undefined
    ? `The ${answer} value at ${at} is missing, an accessor, or not what the provider contract allows there${forRequest}, so Studio did not read it.`
    : `The ${answer} has the key ${name} at ${at}, which the provider contract does not define there, so Studio did not read it.`;
}
