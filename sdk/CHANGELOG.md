# @libredb/provider-sdk

## 0.23.0

### Minor Changes

- 4b8df75: A session of the active sessions panel may state in `sender` who its statement says sent it: a name, a part such as a page, a job or a tool, and what else the statement's comment says.
  `readStatementSender` in `@libredb/provider-sdk/sql` reads it from the statement's text under an engine's grammar, and answers the statement without that comment, cut at 500 characters.
  `checkPanelAnswer` refuses a sender that names nobody or holds a text past `STATEMENT_SENDER_MAX`, and a host whose SDK is older refuses the member.

## 0.22.2

### Patch Changes

- 24fe744: The contract says when a field an engine declares for itself is `identity`, where its class is granted, and that the class is chosen before the first release.

## 0.22.1

### Patch Changes

- ddc5f0a: The contract says who keeps a name two packages claim: the package the host ships, and only the other one is refused.
  It also says that a host may reserve the engine ids of its publisher's packages.

## 0.22.0

### Minor Changes

- 1ebb710: The console execute answer carries the statement's figures (`ExecuteAnswer.stats`): a bounded list of provider-described
  items `{ key, label, value, unit?, hint? }`, with an optional `inline: true` marking the figures a person reads at a
  glance, so the host and the UI render the figures a provider gives without knowing any engine's counters.
  The ClickHouse provider describes its statement's rows and bytes read, memory usage of a write (ClickHouse 25.11+),
  the result's rows, the written rows and bytes, the rows it expected to read and the rows before a LIMIT.

### Patch Changes

- d243716: The LICENSE file names SEKOYA GRUP BİLİŞİM VE TEKNOLOJİ LİMİTED ŞİRKETİ as the copyright holder, where it named LibreDB.
  The licence stays MIT.

## 0.21.0

### Minor Changes

- dd6864b: `jsonListReader` in `@libredb/provider-sdk/net` also reads a list that stands deeper in the answer, named by the path of the objects around it, such as `["data", "result"]`.
  
  `jsonSize` in `@libredb/provider-sdk/values` takes a bound on the lists and objects of a text by themselves (`containers`), for an answer that may hold millions of numbers in few lists, as vectors do.
- e2b494f: `createLine` in `@libredb/provider-sdk/net` gives results that are read over several requests a place each, first come first served.
  A result that keeps its place to its end never waits for a socket that the results behind it hold.

## 0.20.0

### Minor Changes

- 94ee59c: `@libredb/provider-sdk/values` reads the JSON text of an answer that a package has whole.
  
  - `jsonSize` counts its values, members and lists before it is parsed, up to the bounds the package gives.
  - `parseExact` parses it with each number that a double would change kept as its literal (`RawNumber`), in the memory and the time of `JSON.parse` where there is none.
  - `numbersAsTexts` shows such a value with those numbers as the texts of their digits.

## 0.19.0

### Minor Changes

- 59c3a99: A transport of `@libredb/provider-sdk/net` can state the `authority` of its server, the host and port the server knows itself by.
  Every request's Host is then written from it, for a server behind a tunnel that answers only to its own name.
  The socket, its lookup, the TLS identity and the server name of the handshake stay the connection's, and a signer signs the Host that is sent.
  Without it nothing changes.
- e34d64a: A package takes less memory for the documents and lists of a large result.
  
  - `readerSource` keeps none of the rows it answered. It held them until the next ones came, so many results that waited each held a batch as values.
  - `RowQueue.read` answers at most as many bytes of rows as it is asked for, one row at least, so a package can hold rows as the server sent them and make their values a part at a time.
  - `staysText` says whether the documents and lists of a row take 1 MiB or more and have more than 250,000 items together (`ROW_MAX_PARTS`), which are then shown as their text.
  - `readerSource` says in which columns a row it answered shows such a text, where its reader names their places (`RowReader.textPlaces`), and `staysTextWarning` is what it says.
  - `textInPieces` writes such a text where the server sends the value in another form, in the memory of the text alone.
  - `jsonListReader` answers the lists and objects of such a row as the text the server wrote, and says where they stand in their rows (`textPlaces`).
  - `compactRecord` makes an object of the keys a database has in the memory a parsed one takes. Node.js can take far more for one that is made key by key. The value codec, `keyRowsByPosition`, `uniquelyKeyedRows` and the copy of a drawn plan make theirs with it.

## 0.18.0

### Minor Changes

- 1534873: `openGrpcChannel` takes an optional `keepaliveTimeMs`, the pause between two HTTP/2 pings while a call is open, from 10,000 to 600,000.
  A package states it where its server ends a call that was silent for long because of the pings.
  Left out, it stays 10,000, so a package that does not state it behaves as before.
  
  A unary call of the gRPC channel takes an optional second signal, `signalUntilSent`, as a request of the text transport does.
  It stops the call only until it can be sent, and the failure is then the package's `unsent` error; from then on it does nothing.
  A package states it for a call whose answer it must wait for once it was sent, such as a commit.
  
  A request of the byte transport takes `signalUntilSent` too, with the same meaning as on the text transport: it stops the request while it waits for a socket, its lookup, its connect or its TLS handshake, and does nothing once the request can be written.
  The memory byte transport of `@libredb/provider-sdk/testing` takes it as well, until its answerer is called.

## 0.17.0

### Minor Changes

- e428a40: `indentedJson` in `@libredb/provider-sdk/calls` writes a value as the JSON text of a source part: indented by two where that stays within the bound of a source text, or within a bound that is given, and on one line where it would not.
  The length is counted before anything is indented, so a small value that is nested deeply takes no memory for an indentation nobody is shown.
- 5eb24b3: `neverSent` in `@libredb/provider-sdk/net` says whether a request that its signal stopped never left the process, on the text and on the byte transport.
  A package that has to end what a request began learns from it that there is nothing to end.
  A request that is cancelled while its lookup is called is not sent.
- e428a40: `signalUntilSent` of the text transport stops a request until it can be written: through its wait for a socket, its lookup, its connect and its TLS handshake.
  From then on it stops nothing.
  A failure it causes is one that `neverSent` is true of.
- 8dad218: `sigV4Signer` in `@libredb/provider-sdk/net` signs the requests of the text transport with AWS Signature Version 4.
  
  - A package gives it the keys, an optional session token (`SigV4Credentials`), the region, the service's name and a clock, and passes it to `createTextTransport` as `signer`.
  - It signs Host, Content-Type and every `x-amz-*` header with the request's text, and reads no key from an environment variable, a file or a metadata address.
  - It refuses what it would sign wrongly, before anything is sent: a path with other than unreserved characters or with an empty segment, `.` or `..` in it, a query, and a body of the byte transport.
    An empty key, session token, region or service is refused when the signer is made.

### Patch Changes

- e428a40: The next request in line takes the place of one that failed once the connection of that one has closed.
  So a transport that is closed right behind a cancel or a failure opens no connection for a request that waited.
- ec8e095: An answer that comes in many small parts takes memory for its bytes alone.

## 0.16.0

### Minor Changes

- fa4428e: A package can read a large HTTP answer as Studio asks for its rows.
  
  - The text transport's `requestInParts` answers once the headers came and passed the checks of `request`, and `read` then answers the body from the connection a part at a time, while the server waits with the rest. `rest` reads what is left as one text up to a bound, and `close` lets go of it.
  - A request may carry `signalUntilSent`, a signal that stops it only while it waits for one of the transport's sockets. A write that was not sent then never is, and one that was sent is told by its own answer.
  - A request in line whose own signal also stopped the request ahead of it is not started in its place, so no connection is opened for it.
  - `createTextTransport` answers a `TextTransportWithParts`; `TextTransport` is as it was.
  - `jsonListReader` reads such a body where it is one JSON object with the rows in a list, or that list alone: it answers the rows as they end, and the rest of the object apart from them. A long text that is a cell of a row, or an item of a cell that is a list, is decoded from the bytes it stands in, which takes one copy of it less. A package whose server writes numbers that `JSON.parse` would round gives it a parser of its own.
  - A source says with `boundApplied` as it closes (`SourceEnd`) that a bound of the package's own ended its rows, where only the end of the result tells it.
  - `encodedRowBytesWithin` measures a row as `encodedRowBytes` does, and reads no more of it than a limit. Both take less time where a row's texts are plain ASCII, a third of it for long ones.

### Patch Changes

- a27c67b: `hasLoneCarriageReturnInLineComment` reads a comment inside brackets as one outside them, where the brackets open a subscript or an array.

## 0.15.1

### Patch Changes

- 6edc81e: The published package is built with tsdown 0.23.13 and TypeScript 7.1.2.
  Every entry point exports the same names as before, and only the names inside its shared chunks changed.

## 0.15.0

### Minor Changes

- 00ff214: A batch may say two more things of a result that is read as the host asks for it.
  `nextRowBytes` is the size of the next row where that row is large by itself and was not read yet, so the host makes room for it before it is in memory; `RowQueue.announce` says it for a driver that pushes its rows, which waits until the next pull asks for the row.
  A pull asks for that size with `readsNextRowBytes` in its limit, as the pump's do, and `readerSource` answers a pull that does not without it, so a package that announces its rows still runs in a host of an older SDK.
  `newColumns` are columns that come after those the result had so far, which a result of sparse rows adds with the batch that has the first row with them, so a document store need not read every document to state its columns.
  The pump hands the added columns on with the rows of their batch and answers them as the page's `newColumns`.
  A host of an older SDK refuses a batch that adds columns.
  `CONNECTION_REUSE_MAX_BYTES` is the most one statement reads on a connection a package uses again, where the server sends a result without being asked for more: the kernel keeps a larger receive buffer for one that read more, in the memory of Studio's container.
  `encodedRowBytes` counts the size of a row without building its text, which took several times the row where it holds many characters that JSON escapes.
  The source `readerSource` makes always says an end as it closes, an empty one where its reader has nothing to say, so the host knows that the rows were still coming when `execute` answered and adds the time it waited for them to `executionTimeMs`.

### Patch Changes

- 00ff214: `RowQueue.read` leaves the rows and the end that a driver hands over within its `resume` to the next read, where the read before it could say that the result was done and lose them.

## 0.14.0

### Minor Changes

- a10385b: A manifest may say where the server looks a login up, for an engine that looks it up in one database: the optional `connection.dialog.loginContainer` names the field that holds that database, and the one used where nothing names it.
  A host that fills the container field from the server's list writes that database into the empty field, so a chosen name leaves the login where it was.
  The validator refuses the member beside no container field, beside a server level, and on a field whose value the dialog does not always show.
  A host whose SDK is older than this one refuses a manifest that states the member.
  The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
- 68f1e43: A result source may read its rows from the database as the host asks for them: `readerSource` is the source over a package's own reader, and `rowQueue` holds the rows of a driver that pushes them, which it makes wait at 256 KiB or 10,000 rows.
  A source may say as it closes what `execute` could not state yet (`SourceEnd`): its row count, the warnings that came later, how many results followed and the session state after a statement inside a transaction.
  The pump hands it on as the page's `sourceEnd` and refuses any other answer by name (`close-answer-unreadable`).
  A source states `runsWhole` where its statement runs to its end however few of its rows are read, as every one behind `rowsSource` does; a host that needs a statement's effect and only its first rows closes such a source after them.
  `pumpRows` pumps a page and hands the rows of each batch on as it reads them, with their size, keeping none; `pumpPage` is built on it and answers what it did.
  `serve` walks a result's JSON texts as its source closes, as Studio does, and carries them with the answer to that close, so a test that read them before closes the source first.
- ff26c6f: `SELECT ... INTO` is read as the write it is.
  A grammar states with `selectInto` where a SELECT takes an `INTO`, as PostgreSQL's, SQL Server's and MySQL's now do, and `readSelectInto` finds the clause under it.
  On SQL Server such a statement is sent as written: the row bound of a page is no longer put into it, so a copied table holds every row and not the first page.
  On PostgreSQL Explain declines it and says why, since a plan measured by running the statement created the table.
  SQL Server's grammar now states that a backslash escapes no quote, so a statement with a text such as `'C:\'` is read to its end.

### Patch Changes

- 875c691: The validator refuses a field that cannot name a database as an alias in `connection.serverLevel.alsoNamedBy`, with the code `server-level-alias-role`: an alias is `database`, or a field the engine declares as its agent identity.
  The contract says that a value of only white space in the server level's field or an alias counts as empty, and that a package raises `offset-unsupported` only before it sends a request of the statement.
  The manifest schema does not change.

## 0.13.0

### Minor Changes

- a6f689f: Allow a session to withdraw its transactional DDL guarantee through the optional `Refinement.transactionalDdl` member (`"not-guaranteed"`) without withdrawing ordinary transaction support.
  Runtime refinement validation accepts `"not-guaranteed"` and refuses any other stated value as `refinement-unreadable`, and `transactionalDdlNotGuaranteed` reads it by own descriptor.
  A host whose SDK is older than the member refuses the `open` of a session that states it, so a package states it only once its host has this SDK.
- 57ce233: An engine whose connection can reach a whole server may name the other connection fields that pick one database, in the optional `connection.serverLevel.alsoNamedBy`: a connection that sets one of them reaches that database alone.
  The validator refuses a field the engine does not take, and the server level's own field.
  Left out, the level's field and a connection string decide it, as before.
  A host that takes this SDK reads the member wherever it decides whether a connection reaches the whole server.
  A host whose SDK is older than this one refuses a manifest that states the member.
  The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.

## 0.12.0

### Minor Changes

- 8412787: Add an optional `tls` field of type `TlsMode` to container discovery variants (`engines[].discovery.variants[].tls`), left out where a discovered connection connects without TLS (`disable`), with absent reading `null` in `ABSENT_READINGS`.
  The manifest validator refuses a variant TLS mode that the engine's own `connection.tls.modes` does not list as `discovery-tls-mode-unlisted` at `${pointer}/tls`.
  Clarify the `engineDiscovery` schema description and `DiscoveredContainer.commandPasswordVariable` so both state that Studio hands the function the matched command password key only where it is one of the engine's declared `envKeys`, for both a literal match and a `$NAME` or `${NAME}` reference.
  The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
- 92b7e9f: A `refused-before-send` error may state a `position`, as a `query` error may, so a package whose own parser refuses a statement can say both that nothing was sent and where the statement is wrong.
  A host that does not read the position on this kind answers the failure as before, without it.
- 94b8c82: Add the optional `migrationDdl.dropConstrainedColumn` declined change for engines that refuse to drop a column covered by a source-side constraint directly (refs libredb/libredb-studio#3873).
  It accepts the same `{name}` fill as `dropColumn` and defaults to absent (`null` in `ABSENT_READINGS`), so existing manifests stay valid and unchanged engines keep their `dropColumn` behavior.
  `MIGRATION_DECLINE_FILLS` lists the new slot, so a host that types a writer for every `MigrationDeclineSlot` compiles only once it writes this one.
  The manifest schema digest `MANIFEST_SCHEMA_SHA256` changes with this schema addition, so hosts and validators move together.

## 0.11.0

### Minor Changes

- 3bd9bb7: A manifest may name the connection field a host can fill from the server's own list of databases: the optional `connection.dialog.containerField`.
  The validator refuses a field the engine does not take, one that names no database on the server, one a field rule requires, one that is not the field of the engine's server level, one on an engine that opens a local file, and one on an engine with no containers to list.
  Left out, the host offers no list, as before.
  A host whose SDK is older than this one refuses a manifest that states the member.
  The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.

## 0.10.1

### Patch Changes

- 6bd9b56: Document that the value after a command password flag is first compared with the upper-case keys of engines declaring that flag (so a password shaped like `$NAME` matches its own key, and an empty or oversized value matches nothing), and is read as a `$NAME` or `${NAME}` reference only if none matches, matching Studio's CapRover exporter since libredb/libredb-studio#3947.
  No runtime or validator behavior changes.
  The manifest schema's description of `engineDiscovery` changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.

## 0.10.0

### Minor Changes

- f11c965: A request of the text and byte transports of `@libredb/provider-sdk/net` takes `closesConnection: true`, which closes its connection once it is answered, so the next request opens a new one.
  It is for a request whose server is known to write bytes past the end of its answer, which the next request on the same connection could read as its own answer.
  Without it a request leaves its connection open for the next one, as before.
- 118f133: An SQL engine can state how it lists the values of its text columns that hold few different ones, in the new optional member `agent.overlay.dialect.columnValues`, `{ compose, build }`, so Studio's agent can compare with a value as it is stored.
  `compose` answers one statement that reads the engine's statistics and no table, and `build` the values of each column from its rows; the types are `AgentColumnValuesComposer`, `AgentColumnValuesBuilder` and `AgentColumnValues`.
  `checkFunctionAnswer` holds the answer to one column a row and to the most values Studio asked for, and a value to `COLUMN_VALUE_MAX_CHARACTERS`.
  The manifest validator refuses the member beside no catalog capture (`column-values-without-catalog-capture`).
  `agentColumnValues`, Studio's setting for it, joins the names of a stored connection that no engine declares as a field of its own.
  A LibreDB Studio without this version refuses a manifest that states the member, so a Studio takes a provider that states it only together with this SDK.
  A manifest that leaves it out validates and reads as before.
- 2f253ba: A confirmation reader can be told the connection its statement would run on, so a package refuses a write the connection does not allow in place of asking for a confirmation of it.
  `ConfirmationReader` takes an optional second argument, `ConfirmationConnection`: the connection's `readOnly` mode, its `seedId` where it came from an operator's seed, and `fields`, the values of the fields the engine declares for itself.
  The new `confirmationConnection` builds it from the declared fields alone, so no field of the contract, a password among them, is in it, and a declared field that is stored as secret is left out and named in `withheld`.
  Told a connection, a reader answers what it answers without one, or a refusal, never fewer operations and never a lighter ask, nor a heavier one.
  `checkConfirmationReader` hands the reader the `connection` its options state and finds any other answer as `changed-by-connection`.
  A reader that takes the statement alone stays valid, and a LibreDB Studio that hands no connection reads every package as before.
  The schema's description of the `package-function` reader says so too, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.

### Patch Changes

- 70f11a0: A request sent after a refused one no longer waits for its time limit when the server left the refused body unread and the connection open.
  The byte and text transports now close the connection of a request that carried a body and was answered 400 or above, and the next request opens a new one.
  A refused request without a body, and an accepted one with a body, still leave their connection open for the next request.
- 029f99c: The internal declaration files under `dist/` are split and named differently, because the package's types are now built apart from its modules.
  The import paths and the exported types stay the same.

## 0.9.0

### Minor Changes

- bd15e93: `createByteTransport` sends PUT and DELETE where it is built with them in the new `writeMethods` option; without the option it sends GET and HEAD alone, as before.
  A PUT takes a `body` of bytes and a content type, is always sent with its length, and hands its bytes to the request signer as `bodyBytes`.
  On the byte transport a request whose answer is read before its body was written ends with that answer and frees its socket, instead of holding the socket while the server reads no more.
  `memoryByteTransport` answers writes under the same rules.
  A request's own header may hold 8192 bytes instead of 1024, on the text and the byte transport, since one can name an object by its percent-encoded key.
- 2ca72df: A package can put a file under an object's name through the new optional call `objects.upload`, for the object kinds that state the new optional member `takesUpload`, `{ maxBytes }`.
  A `look` request answers what is there, with a sentence on what becomes of it, or why the object takes no file.
  A file of at most `UPLOAD_PART_BYTES` (8 MiB) goes in one `whole` request; a larger one goes through `begin`, one `part` request for each 8 MiB, and `finish`, or `abort`.
  Each `part` request carries the file's `size`, so a part of any other length than `uploadPartBytes` answers for its number is refused.
  A write carries what the look answered, and answers `{ changed: true }` where the target is no longer that.
  A `whole` or a `finish` whose outcome is not known answers `{ unconfirmed }`, a sentence, and a raised error says that the write was not carried out.
  A kind whose `maxBytes` fits one part is sent `look` and `whole` alone.
  `checkUploadRequest` and `checkUploadAnswer` hold requests and answers to their bounds, refused as `request-upload-not-stated`, `request-upload-parts-not-stated`, `request-upload-value-refused`, `upload-answer-unreadable`, `upload-write-answer-unreadable` and `upload-begin-answer-unreadable`, and `serve` carries the call.
  `safeguards.writePaths.objectUpload` is a fifth write path, left out where the package has no code that sends an upload, and `policy.writeReach` sums it in.
  The manifest validator refuses `takesUpload` in a package that does not offer the call, the call offered by an engine with no such kind, and an engine of a package that offers it whose write path is left out.
  A LibreDB Studio without this version refuses a manifest that states any of these members, so the order is this SDK, then a Studio released with it, and only then a provider that states them.
  A manifest that leaves them out validates and reads as before.
  `createByteTransport` and `memoryByteTransport` also send POST where they are built with it in `writeMethods`, with a body and under the same rules as PUT.
  The `contentType` of a request's `body` is optional: where it is left out no Content-Type is sent or signed.
- 5df21f5: Three tool names are reserved for Studio's agent: `search_schema`, `describe_tables` and `read_result`, in the new export `AGENT_RESERVED_TOOL_NAMES` of `@libredb/provider-sdk/manifest`.
  The manifest validator refuses a curated reading whose tool takes one of them (`agent-reading-tool-studio`), and a rule, description or notice that the validator reads for tool names and that names one (`agent-tool-not-offered`), unless it is written as an absence, such as "there is no search_schema".
  A name in the list is no claim that Studio defines the tool yet, and `AGENT_TOOL_NAMES`, `AGENT_STUDIO_TOOL_NAMES` and `AGENT_WORKFLOW_TOOLS` are unchanged.
  The schema's descriptions of a reading's tool and of the ungrounded planning sentences say so too, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.

## 0.8.0

### Minor Changes

- b45a874: An index of an object's detail can state `constraint`, the kind of the constraint that owns it: `primary-key`, `unique`, `foreign-key` or `exclusion` (`IndexConstraint`).
  A provider states it where the engine refuses to drop the index while the constraint stands, or refuses to create an index of that name, or has no index statement that can name it, and leaves it out for an index that index statements create and drop.
  `checkTreeAnswer` and the testing kit read the member and refuse any other word at its pointer.
  A host whose SDK is 0.7.0 or older refuses a detail whose index states it, as `tree-answer-unreadable`, so a host takes a provider release that states it with this SDK release beside it.
- ea7d0cf: A package can hand over an object's stored bytes in ranges through the new optional call `objects.content`, for the object kinds that state the new optional member `hasContent`.
  A `stat` request answers `{ size, revision, fileName, mediaType }`, or `{ unavailable }`, a sentence, for an object whose bytes the package does not hand over.
  A `read` request hands back that revision and size and answers `{ bytes }`, exactly the range asked for, cut only by the object's end, at most `CONTENT_CHUNK_MAX_BYTES` (4 MiB), or `{ changed: true }` where that revision can no longer be read.
  A `stat` may name an older `version` only for a kind that states the new optional member `hasContentVersions` beside `hasContent`; `checkContentRequest` refuses one for any other kind as `request-content-version-not-stated`.
  `checkContentRequest` and `checkContentAnswer` hold requests and answers to their bounds, an answer too long, too short, not bytes or of two forms at once refused as `content-answer-unreadable`, and `serve` carries the call.
  The manifest validator refuses `hasContent` in a package that does not offer the call, the call offered by an engine with no such kind, and `hasContentVersions` without `hasContent`.
  A LibreDB Studio without this version refuses a manifest that states any of these members, so the order is this SDK, then a Studio released with it, and only then a provider that states them.
  A manifest that leaves them out validates and reads as before.
- f29dc6e: The overview panel can state `metrics`, at most 12 figures of the engine's own, for an engine whose state is not a database size and a table count.
  Each is `{ id, label, value, unit?, status?, detail? }`: `value` a finite number or a short text, `unit` one of `count`, `per-second`, `bytes`, `percent` and `milliseconds` beside a number, and `status` one of `ok`, `warning` and `critical`.
  `checkPanelAnswer` refuses a longer list, a repeated `id`, an unknown unit or status, a unit beside a text and a text past `OVERVIEW_METRIC_TEXT_MAX`, and `serve` carries the metrics.
  A LibreDB Studio without this version refuses an overview that states `metrics`, so a package may state it only for a Studio released with it.
  An overview without `metrics` reads as before.
- e4854c7: A manifest's row action states `activates` only as true, and leaves it out where activating a row opens the object's source, which is what most row actions do.
  A manifest that states it as false is refused as `default-stated`, and SDK 0.7.0 or older refuses one that leaves it out as `missing-key`, so a host takes this SDK release and this Kubernetes release together.
  A composed object model still states it for each action, as true or false.
  Breaking: `KindRowAction` has `activates` as true or absent, no longer a boolean, so code that is handed a composed model's action takes `ComposedRowAction`, which `@libredb/provider-sdk/manifest` now exports.

### Patch Changes

- fb97692: The transports of `@libredb/provider-sdk/net` take an answer whose server writes more bytes than the answer has as the whole answer it is, where they failed the request as an answer cut short.
  That holds for bytes past a `Content-Length`, after the last chunk, and after an answer that has no body, such as one to HEAD.
  A Ceph Object Gateway answers some errors that way.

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
