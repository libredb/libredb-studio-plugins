# @libredb/provider-sdk

## 0.7.0

### Minor Changes

- 6173858: A result source can state `jsonTexts`, the engine's own text of each cell whose JSON document holds a number the parse changed: an iterable of `{ row, column, text }`, row by row, both places counted from 0.
  Studio walks it at most once, after the rows and no further than the first text past the page, so a source may make each text as it is asked for.
  The cell stays the parsed document, so a LibreDB Studio that does not read the texts answers the result as before.
  `checkExecuteAnswer` refuses a first result's `jsonTexts` that cannot be walked, and `serve` carries the texts.
  `parseChangesNumber(text)` in `@libredb/provider-sdk/values` answers whether `JSON.parse(quoteUnsafeIntegers(text))` changes a number: an integer past the safe range becomes its digits in a string, and a number whose digits a double does not keep, such as `0.33333333333333333333` or `1e400`, is rounded or lost.
  A number only written another way, such as `19.90` or `1e2`, is not changed.
  `doubleKeepsDigits(decimal)` answers whether a double keeps every digit of one decimal.

## 0.6.0

### Minor Changes

- d250d16: A `query` error can state `position`, where the engine places the fault in the statement the host sent: `providerError("query", { message, position })`.
  It is a whole number from 1, in UTF-16 code units, so `statement.slice(position - 1)` begins at the fault, and one past the last unit where the statement ends too early.
  `providerError` refuses a value that is not a whole number from 1, and a position on an error of another kind; `isStatementPosition` is the same rule for a host.
  The position is a property of the error under `PROVIDER_ERROR_POSITION_KEY`, `Symbol.for("libredb.provider-error-position")`, beside the record and not in it, so a host that does not know the key answers the error as before.

## 0.5.0

### Minor Changes

- fe05957: Every `CallRefusalError` carries a frozen record of its refusals under `CALL_REFUSAL_KEY`, `Symbol.for("libredb.call-refusal")`, as a provider error carries its record under `PROVIDER_ERROR_KEY`.
  `callRefusalRecord(value)` reads that record from any thrown value, so a host reads a refusal thrown by another copy of the SDK without its class or its name; it answers null for a value that carries none and throws a `TypeError` naming the member of a malformed record.
  The error's name, message, `refusals` and `cause` are unchanged.
  `CallRefusalError` now throws that `TypeError` for a refusal that is not one, instead of carrying it.

## 0.4.0

### Minor Changes

- 381ca59: A connection string's paste states exactly one reading by its shape: the schema's `connectionStringPaste` is a union of `connectionStringReaderPaste`, a named reader with the texts it claims, and `connectionStringUrlFormPaste`, a URL form with no reader and no claims.
  Breaking: the generated `ConnectionStringPaste` is the union `ConnectionStringReaderPaste | ConnectionStringUrlFormPaste`, no longer an interface, so reading `reader`, `claims` or `urlForm` needs a narrowing such as `"urlForm" in paste`, and in the reader branch `claims` is required.
  Breaking: `SchemaRefusalRule` loses `paste-reading-not-one`, `paste-claims-missing` and `paste-claims-with-url-form`, since the schema now refuses each of those states, as `no-variant` at the paste's pointer.
  Breaking: every other fault inside a paste, such as a wrong `formats` list, an unknown key or a reader name of the wrong pattern, is now one `no-variant` at the paste's pointer instead of a refusal at its own pointer, as every other union of the manifest reads.
  Breaking: `ABSENT_READINGS` loses `engines[].connection.connectionString.paste.reader`, so `AbsentReadingMember` loses that key, since a reader is required in its branch.
  The schema digest `MANIFEST_SCHEMA_SHA256` changes, so a host and its validator move together.
  No manifest that is valid today becomes invalid.
- 08106c5: `checkAgentReadingAnswer` answers a declared refusal with the reading's own row for its code: the read answer is now `{ kind: "refused", code, refusal }`, a frozen record of the check's own, `refusal` the row by reference, where it used to be the package's object by reference.
  The answer's type is the new `DeclaredAgentReadingAnswer`, which is assignable to `AgentReadingAnswer`, so a caller typed against the old answer still compiles.
  Rows and `over-ceiling` are answered as before.
  The testing kit's `checkAgentReading` and served `agent.reading` still answer a declared refusal in the package's own form, `{ kind: "refused", code }`.

## 0.3.0

### Minor Changes

- 8b6b82d: The console entry exports `readConsoleRequest`, which reads a console text as `parseConsole` does and answers `{ ok: true, request }` or `{ ok: false, refusal }` instead of throwing the grammar's refusal.
  The refusal is the same `ConsoleRefusal` `parseConsole` throws, and anything else thrown passes as itself.
  `ConsoleReading` names the answer's type.
  `parseConsole` is unchanged.
- b22854d: The compose entry exports `composeServerLevelModel`, which answers the object model of a connection that reaches the whole server: the engine's composed model with its server level put above its container levels as the level `SERVER_LEVEL_CONTAINER_ID`, `catalog`, in the level's own words, every other member as composed.
  A model that states a `catalog` level already, which the validator refuses for an engine that states a server level, is refused by a thrown error naming `server-level-catalog-declared`.
  The validator's rule `server-level-catalog-declared` reads the same constant.

## 0.2.1

### Patch Changes

- d58da52: The published package is built with tsdown instead of tsup, because tsup does not support TypeScript 7, and its declarations are written by TypeScript 7.
  Every entry exports the same names as before, and a TypeScript 7 consumer type-checks against it with no path mapping.

## 0.2.0

### Minor Changes

- 5e3d1a9: An engine's connection can state `hostReading`, the forms its host field takes when the host holds a name of the engine's own, such as an account identifier or its URL, and the host each form names.
  The validator refuses a host reading on an engine that takes no host field, offers an SSH tunnel, or states a host endpoint or host URI schemes, and refuses a form whose pattern does not compile or is not portable.
  The Snowflake manifest states its Account field's host reading, which takes the account identifiers, hosts, account URLs and Snowsight URLs its open takes, as LibreDB Studio 1.3 did, and reads no host longer than 253 characters or with a label longer than 63.
  Each form bounds what it reads by length, the identifier and account URL forms at their start and the Snowsight forms at each label, so a long pasted text is decided in time linear in its length.
  A host whose SDK is 0.1.1 refuses this Snowflake manifest by its unknown `hostReading` key, so a host takes this Snowflake release with the SDK release beside it.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
