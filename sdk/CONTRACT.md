# Provider contract 0.1

This is the contract between a provider package and the host that loads it, LibreDB Studio.
A package states what its engines are and what its code answers; the host decides what it may do with them, calls the package in its own process and holds every answer to the contract's shapes.

The contract has no clause numbers.
Each rule lives in the SDK's code, its docblocks and its tests, and each section below names the entry point that holds it.
How to build a package step by step is the [provider author's guide](README.md).

## 1. Version

The contract is `0.1`.
The manifest names it in `contract`, the SDK states it as `PROVIDER_CONTRACT` in `@libredb/provider-sdk/calls`, and the record a package exports carries it.
A host serves exactly one contract and compares the manifest's with its own before it applies the schema, refusing another as `PROVIDER_CONTRACT_UNSUPPORTED`.
The manifest schema is pinned by its SHA-256, `MANIFEST_SCHEMA_SHA256` in `@libredb/provider-sdk/manifest`: `compileManifestValidator` refuses schema bytes with any other digest, so a validator always reads the schema its SDK was built with.
A package and its version are the package's own; nothing in the contract ties a package's version to the host's.

## 2. The package

A package is a directory holding:

- `package.json`, with a `name` and a `version`, and `"type": "module"` where its entry ends in `.js`;
- `libredb-provider.json`, the manifest, at the root;
- the files its build wrote, among them the ES module `runtime.entry` names.

The package's name, version, licence and Node.js range live in `package.json` only, never in the manifest.

The artifact a host admits is a bundle:

- every static import of every module file is a relative path that stays inside the package, or a name of Node.js's built-in list; a bare specifier is outside, whatever `node_modules` the package holds, so drivers are bundled in;
- no module loads code at run time where the import record cannot see it: no `createRequire`, no `import()` or `require()` of anything but a string, no `require` read other than to call it;
- no TypeScript file, in any letter case, a declaration file included;
- no native addon, except in a package the host's own distribution ships, which may hold the addons its `runtime.native` targets name: anywhere else a `.node` file is refused, and so is a manifest that declares `runtime.native`, unless every entry states `neededWith` and each of those variables is unset or empty in the host's environment;
- `runtime.stateDirectory` is honoured for a package the host's own distribution ships and for one the host installed from the provider catalog and verified, never for a package an operator placed.

The provider catalog is the package `@libredb/provider-catalog`: it lists each version of the provider packages that the release of [libredb-studio-plugins](https://github.com/libredb/libredb-studio-plugins) published, and none from elsewhere.

The providers directory holds each package as `<name>/<version>/`, or `@<scope>/<name>/<version>/`, beside its lock, `providers.lock.json`.
The lock pins every file of each package by its SHA-256 digest and records every import of every module file.
The directory must be writable only by the operator: the host reads the entry through the runtime's loader after it checked the lock, so a later change to a file is not seen.

## 3. The manifest

The manifest is JSON, read against `@libredb/provider-sdk/manifest.schema.json` (JSON Schema 2020-12) and the code rules the schema cannot state.
`compileManifestValidator(schemaBytes)` answers a validator whose `validate` reads a whole manifest and `validateEngine` one engine declaration.
A refusal names its rule and a JSON Pointer, never a value of the manifest; `SCHEMA_REFUSAL_RULES` lists the rules and `refusalSentence` words one.

Its top-level members:

- `contract`: section 1.
- `runtime`: the required `entry`, the bundle's package-relative path, and the optional `env`, every environment variable the package reads, each with its purpose, `native`, `stateDirectory` and `metadataEndpoint`.
- `calls`: what the package's code answers beyond the mandatory calls, a fact of the package and not of an engine (section 5).
- `engines`: one declaration per engine the package serves, at most 64, each engine id unique.
- `compatibility`: the products the package was measured against, each naming a declared engine, its versions and the versions tested.
- `vendor`: keys of the package's own, which the host never reads.

An engine declaration states its id and display name, whether it is `external` or `embedded`, its connection (fields, defaults, TLS modes, SSH tunnel, the files it opens on the host), its facets, its editor, its policy and MCP claims and its safeguards.
It may add the object model, the agent segment, statement language data, SQL text, SQL writing, migration DDL, SQL statement facts, a grant, presentation, cautions, a sample, container discovery and resource discovery.
The schema's descriptions say what each member means.

A field an engine declares for itself (`connection.declaredFields`) has one of three classes.
`secret` is kept sealed in the host's store, `public` is readable there, and `identity` is readable there and bound into every sealed value of its connection, so a saved secret opens only while the field holds what it held when the secret was saved.
State `identity` for a readable field that, changed alone, decides where a credential is sent, as whom it signs in or how safely it travels: the address at which a client asks for its token, a second user name, or a way to sign in that sends the secret itself where another one only proves it.
Stated as `public`, such a field could be changed in the store by itself, and the saved secret would go where the new value leads.
A scope says what is asked for after the sign-in and is `public`.
State the same class in `grants.connectionFieldClasses`: a field the grant leaves out, or names with another class, is stored as `secret`.
Choose the class before the first release: a field moved into or out of `identity` later makes every saved secret of a connection that holds it unreadable, while a new field is safe.

`connection.dialog.containerField` names the connection field whose value is a container at the top of the object tree.
A host that fills it from the server opens the connection as the person typed it, with the field empty or not, reads `objects.tree`'s containers with no parent, and closes the session; where the engine states `connection.serverLevel` it leaves a typed value out.
State it only where the package opens a connection whose field is empty, since a person who knows no name has none to type, and only where each name the tree lists at its top level is a value the field takes.
The validator refuses a field the engine's own rule requires; the rest it cannot see.
A host whose SDK is older than the member refuses the whole manifest.
Left out, the host offers no list, as every host did before this member.

`connection.dialog.loginContainer` says where the server looks a login up, for an engine that looks it up in one container: the one its `field` names; where that is empty, the one the container field names; where both are empty, `unnamed`.
A host that writes a listed name into the container field writes the container that list's login was looked up in into an empty `field`, where the connection names a user; a value the person typed stays.
State it where a chosen name would otherwise move the login, so that the user the list was read with is refused in the chosen container, and state an `unnamed` that `field` takes: the validator does not hold it to that field's own rules.
The validator refuses it beside no container field, beside a server level, and on a field whose value the dialog does not always show.
A host whose SDK is older than the member refuses the whole manifest.

`connection.serverLevel.alsoNamedBy` names the other connection fields that pick one database, where the server level's own field is not the only one.
A host reads a connection as reaching the whole server only where the level's field, every field in `alsoNamedBy` and the connection string are empty.
Studio reads a value of only white space in the level's field, or in a field of `alsoNamedBy`, as empty, and where it grants the level it hands the package none.
State it where the package opens one database from a second field, such as a service name beside a database name: without it a connection that fills only that field would be read as one that names no database.
The host writes a listed name into the level's field alone, so a field named here may be part of the server fingerprint.
A field that cannot name a database is refused as an alias: an alias is `database` of the vocabulary, or a field the engine declares with `agentIdentity` true, which no secret is.
A host whose SDK is older than the member refuses the whole manifest.

`runtime.native[].neededWith` names the environment variable, declared in `runtime.env`, without which the package never loads that native package.
State it only where every engine of the package opens and answers with the files absent while the variable is unset or empty, because a host then runs the package without them.
Where the variable is set and the file is absent, the package refuses its open with a message that names the variable, and never connects another way instead.
A host refuses a package it did not ship while the variable is set, and serves the package its own distribution ships, where it ships one of that name.

A host whose SDK is older than a member of the manifest refuses the whole manifest.
For a version that needs a newer SDK than the `baseline` of the provider catalog's `needs.json`, the release that publishes the catalog states there the oldest one whose host reads it, so that a host can say that it is too old before it reads the manifest.
A package does not state that SDK itself.

## 4. Required and optional members

A member is required unless it passes three tests:

1. One spelling: exactly one value says the engine has none of it (null, false or an empty list).
2. Direction: under that value the host only does less; a member under whose none value the host would skip a refusal, a confirmation, a mask or a guard is required.
3. History: the absent reading is what the host did before the member existed.

A required member is written at its none value where the engine has none.
An optional member's absence is its only spelling of none: the schema refuses the explicit none by its shape, and the validator refuses a member stated at the value its absence reads as, `default-stated`.
A policy or MCP claim is optional where its absence reads as its restrictive value, so a claim whose restrictive value is true is stated only as false.

Every absent reading is one row of `ABSENT_READINGS` in `@libredb/provider-sdk/absent-readings`.
Every reader of a segment reads it through the SDK's composer of that segment (`@libredb/provider-sdk/compose`), which writes each left-out member at its absent reading, so the host and a package read one manifest the same way.

The `$defs/engineDeclaration` description of the schema is the full statement of these tests.

## 5. Calls

The host calls the package's implementation as async functions in its own process.
Every request and answer is data in the value codec's domain (section 8), except the session handle `open` answers, which the host never reads.

Mandatory calls:

- `open(ctx)` opens a session for one connection and answers its handle, and may answer the server's version, the engine user, the cautions that apply and a refinement that narrows the declared calls for this session.
- `close(handle, ctx)` ends the session.
- `health(handle, ctx)` reaches the engine and answers its health.
- `console.execute(handle, request, ctx)` runs one statement and answers result sources, read in batches the host asks for.

Facets, each declared in `calls` as `offered` or `not-offered`:

- console: `cancel`, `endScope`, `transaction`;
- objects: `tree`, `source`, `keyScan`, `edit`, `content`, `upload`;
- maintenance: `run`, `preview`;
- monitoring: `panel`, `poolStats`;
- Test Connection: `check`;
- agent: `reading`.

The implementation has a function for exactly the facets the manifest offers.
An engine facet that a call serves, such as a monitoring panel, may be offered only where the package offers that call.
`calls.console.execute.honours` lists the request fields the package honours: `params`, `offset`, `readOnly` and `plan`; the host never sends a field the package does not honour.

The host checks every request before the call and never calls a facet the session does not offer, a level or kind its object model does not state, or a maintenance operation its engine does not list (`@libredb/provider-sdk/calls`, the `check...Request` and `check...Facet` functions, `CALL_REFUSAL_RULES`).
The host reads every answer once by its closed form before passing anything on (`checkExecuteAnswer`, `checkTreeAnswer` and the other answer checks), refusing a member outside the form by name.
A host whose SDK is older than a member of an answer refuses that answer, unless this section says how it reads the answer without the member.
The release that publishes the provider catalog finds the newer members a package writes and states that SDK as its need.

### Rows read as they are asked for

A result crosses in batches: the host asks for at most so many rows and bytes (`ResultSource.next`), and asks again only once it has taken what came.
A package whose driver can read a result row by row answers `execute` before the result's end and reads the rest as the host asks, so a large result never stands in memory whole.
`readerSource` in `@libredb/provider-sdk/calls` is such a source over a reader of the package's, and `rowQueue` holds the rows of a driver that pushes them until that reader reads them: it makes the driver wait at 256 KiB or 10,000 rows, and lets it go on once they are read.
A package that reads its rows from an HTTP answer sends the request with `requestInParts` of the text transport in `@libredb/provider-sdk/net`, which answers once the headers came and reads the body from the connection as the package asks for it.
A statement that writes is sent with `signalUntilSent`, which a request of the text transport and one of the byte transport both take, where a cancel or the session's close may come before it is sent: until the request can be written, which is through its wait for one of the transport's sockets, its lookup, its connect and its TLS handshake, the signal keeps it from being sent, and from then on it does nothing, so what a write did is told by its own answer.
A unary call of the gRPC channel in `@libredb/provider-sdk/grpc` takes `signalUntilSent` for the same: until grpc-js gave the call a connection it ends the call with the package's `unsent` error, and from then on it does nothing.
Of the failure of a request that either of its signals stopped, `neverSent` there says whether the request never left the process, so that its server began nothing; false means that it may have been sent.
`jsonListReader` there reads the rows from such a body where it is a JSON list of them, or one JSON object that holds them in a list, a row of many megabytes with few copies of it.
A list that stands in an object of that object is named by its path, `["data", "result"]`.
A result that is read over several requests keeps a place of `createLine` there from its first request to its end, on a transport with as many sockets as there are places.
Studio reads one large page at a time, so without a place the result it reads waits for its next request behind the sockets of those that wait for it, until the statements' time is over.
While such a driver waits, a server that is not asked for each part goes on until the connection's receive buffer is full, which the kernel counts as the memory of Studio's container and grows with what the connection has read, to 32 MiB on a current Linux.
So a package closes a connection of such a server that read more than `CONNECTION_REUSE_MAX_BYTES` for one statement, once that statement and a transaction open on the connection have ended.
A package waits until the queue is full or the result ended (`RowQueue.filled`) before it answers, so a small result answers as one held whole does, with its row count, its warnings and every result of the statement.
What only the end tells of a larger one the source says as it closes (`SourceEnd`): its row count, the warnings that came after the answer, how many results followed, whether a bound of the package's own ended the rows, and the session state after a statement sent with `transaction`.
The source of a result whose rows were still coming when `execute` answered always says an end, an empty one where it has nothing else to say, and a source that was whole by then says none.
So the host knows that `executionTimeMs` ended before the statement did, and adds the time it waited for the pulls and the close.
A host that does not know `SourceEnd` reads the result without them, and one whose SDK knows it and not `boundApplied`, which is 0.14 and 0.15, refuses a close that states that member.

One row may be large by itself, and until it was read the host does not know it.
A package whose driver knows the size of a row before it reads it says so where that is `BATCH_MAX_BYTES` or more: the batch before that row states the size in `nextRowBytes`, the next pull reads the row, and the host makes room for it in between.
A package that learns only while it reads a row that it is that large says so then, with the most a row of its may take as the size, and reads the rest of the row at the next pull.
`rowQueue` does both where the package calls `announce`: it makes the driver wait before the row and lets it go on with the pull that asks for it.
Such a batch is not the last, and it may hold no row, but not twice in a row.
Only a pull whose limit states `readsNextRowBytes` is answered a size, which `readerSource` holds to, so a package that announces its rows runs in a host that does not read one.

A document or a list takes many times the size of its text once it is a value, and how many goes by its items.
So a package makes the values of a row only as it answers that row, and keeps none of them once it has: rows that wait do so as the server sent them, and `RowQueue.read` answers no more of them than the bytes it is given.
Where the documents and lists of a row take `BATCH_MAX_BYTES` or more together and have more than `ROW_MAX_PARTS` items, the row shows them as the text the server wrote (`staysText`).
Its reader names their places (`RowReader.textPlaces`), and the end of the source then says in which columns a row that was answered has such a text; a result that `execute` answered whole says it with its warnings (`staysTextWarning`).
`jsonListReader` reads the lists and objects of a row that way, and names their places too.
A package whose server sends such a value in another form than text writes the text itself, a piece at a time with `textInPieces`, as `JSON.stringify` would write the value.
An object whose keys come from the database, a map or a document, is made with `compactRecord` (`@libredb/provider-sdk/values`): made key by key, `{"1000":1}` takes 12 KB on Node.js, and 200 bytes as `JSON.parse` makes it.
A package that parses an answer whole asks `jsonSize` in `@libredb/provider-sdk/values` first how many values it holds, since many small ones take many times the memory of their text, and refuses one past its bound.
An object with a member named by a number counts as ten there, for what Node.js takes for it.
A package whose answers also hold vectors, millions of numbers in few lists, bounds the lists and objects by themselves with `containers`.
`parseExact` there then parses the text with every digit of its numbers: an integer past 2^53, and any other number that a double would change, is a `RawNumber`, which `JSON.stringify` writes back unchanged.
A `RawNumber` is no value of a cell, and the codec does not refuse one: `numbersAsTexts` first makes each the text of its digits.

Of documents, one read later may have a member that none before it had.
A source that states `sparseRows` adds a column for it with the batch that has the first such row, in `newColumns`: columns that come after all those the result had so far, each under a name none of them has.
The rows of that batch and of every later one have a cell for each of them, and the rows before lack them.
So a document store states the columns of the documents it read first and does not read the others to answer `execute`.

A host that does not know `newColumns` refuses the batch that states it, so a LibreDB Studio takes a package that adds columns only together with an SDK that has it.

The host closes a source once it has the page it wants, whether or not the rows ran out, and waits for that close.
A statement that is still running then is stopped only where nothing but its rows is left of it, as of a cursor.
Any other, one that may still write or that others follow in the same text, is read to its end with none of its rows kept, and its failure there is the statement's.
A failure that `next` threw already is not thrown again by the close.

A source states `runsWhole` where its statement runs to its end however few of its rows the host reads: it has ended, as every one behind `rowsSource` has, or the close waits for its end.
Of a script the host answers the first rows of each statement and must have every one run whole.
It closes a source that states `runsWhole` after those rows, and reads any other to its last row, keeping none.
A source that states it therefore states its row count too, up front or as it closes, since the host has not read the rows it would count.
The count of a text of several statements may be of another one than the rows are, so the host reads such a result to its last row in any case and counts them itself.

### A result's JSON texts

Where a package answers a JSON document as its parse, the numbers of the cell are doubles.
Where that parse changed one, the result source may state the document's text as the engine sent it in `jsonTexts`, row by row, under the cell's row and column counted from 0; `parseChangesNumber` in `@libredb/provider-sdk/values` answers whether it did.
The host shows and exports that text where it writes the document as text, and reads the parsed document everywhere else, its JSON export included.
It walks `jsonTexts` at most once, after it closed the source, and no further than the first text past the page it read, so a package can make each text as the walk asks for it.
Some calls do not walk it at all, so a package must not need the walk to let go of what it holds.
Of a result read as it is asked for, the walk has the texts of the rows that were read, and `serve` takes it as the host does, once the source is closed.
The texts are outside the bytes a batch is measured by, so the host counts those it sends on.
Where they do not fit, it ends the page earlier if it can ask for the next one, and otherwise answers the result without them.
A host that does not know the member reads the result as it did before.

### An overview's metrics

Where an engine's state is not a database size and a table count, the overview panel may state the engine's own figures in `metrics`, at most 12, in the order they are shown.
Each has an `id`, a `label` and a `value`, a finite number or a short text, and may have a `unit`, a `status` and a `detail`.
An `id` begins with a lower-case letter and goes on in lower-case letters, digits and single hyphens between them; no two metrics of a list share one, and it stays the same from one read to the next, so the host can follow the figure over time.
`unit` is `count`, `per-second`, `bytes`, `percent`, a share of 0 to 100, or `milliseconds`, and stands beside a number alone.
`status` is `ok`, `warning` or `critical`, the package's own judgement, since the host does not know the engine's limits.
An `id` and a `label` hold at most 64 characters, a text `value` 128 and a `detail` 512 (`OVERVIEW_METRIC_TEXT_MAX`), counted in UTF-16 code units, and none of them is blank.
One metric outside these rules refuses the whole overview, so a package cuts a text of the engine's before it states it.
A figure the engine did not publish is left out, never answered as 0.
The size and the counts of the overview stay required beside the metrics, and the host may leave them out of what it draws where the metrics are there.
A host that does not know `metrics` refuses the answer, so a package states it only once the LibreDB Studio it runs in is released with an SDK that has it.

### A session's sender

Many libraries can write into a statement, as a comment, which application and which page, job or tool sends it.
Where the text a server holds of a session is the statement that session's client sent, a package may state in `sender` who that statement says sent it, and then answers `query` without that comment.
`readStatementSender` in `@libredb/provider-sdk/sql` reads both, the statement and the sender, from the text under the engine's own grammar.
A package hands it the text before it cuts it, since the comment often stands at the end.
`readStatementSender` answers the statement without that comment and cut at 500 characters (`STATEMENT_SENDER_MAX.statement`), so a package that needs the whole text keeps its own.

A sender has a `name`, the application or the agent, a `part`, the page, the job or the tool, or both, and in `tags` what the comment says, each a `key` and a `value`, in the comment's order.
`readStatementSender` leaves an empty value out of them and cuts one longer than 128 characters.
A sender has 1 to 32 tags; a `key` holds at most 64 characters and every other text 128, counted in UTF-16 code units, and none of them is blank (`STATEMENT_SENDER_MAX`).
One sender outside these rules refuses the whole panel, each fault at its own pointer.

A sender is what the statement says of itself: everybody who can send a statement can write any name, so the host shows it as that and decides nothing by it.
The sender of a session that is idle is the one of its last statement, where the server still holds that statement; `activity` tells the host which it is.
A package leaves the member out where it read no sender, and where the text is not the session's own, as where a replica applies a statement another session sent.
An absent sender does not say that there was none: the statement names nobody, the server kept only its beginning, the reader could not tell where a string of it ends, or the statement is past a bound of the reader (`STATEMENT_SENDER_MAX`), as with more than 64 block comments.
A host that does not know `sender` refuses the answer, so a package states it only once the LibreDB Studio it runs in is released with an SDK that has it.

### An object's stored bytes

`objects.content` hands over the stored bytes of one object, such as a file, in ranges, so the memory of both sides stays flat and each range has a deadline of its own.
A kind whose objects have such bytes states `hasContent` in the object model, and the package offers the call exactly where every engine of it states such a kind: the validator refuses either without the other (`object-content-not-offered`, `object-content-no-kind`).

A `stat` request names an object, and may name an older `version` of it by the engine's own id.
Only a kind that states `hasContentVersions` beside `hasContent` is sent a version: for any other kind the host refuses the request (`request-content-version-not-stated`), so a package that reads no versions never answers the current bytes for old ones.
A `stat` answers what a reader is about to take: the `size` in bytes, the `revision`, the package's own text for exactly those bytes, a `fileName`, and a `mediaType` or null where the engine states none.
Where the reason lies in the object or in what the session's account may read, such as an archived object or a withheld value, it answers `{ unavailable }` instead, a sentence that says why.

A `read` request hands back that `revision` and that `size` and asks for `length` bytes from `offset`, and it answers `{ bytes }`.
It repeats no version, so the revision's text alone must lead back to those bytes: a package puts whatever it needs for that into it, such as the id of the version it read.
The size is the revision's too, whatever the object holds now.
A package reads every range from exactly that revision, compared at the engine where it can, so a file is never made of two versions.
Where that revision is gone, because the object was replaced or deleted or the engine discarded the revision, it answers `{ changed: true }`.
An object that has moved on is no reason for that alone: an older version named by `version` stays readable after the object is overwritten.
After `changed` the host breaks the file off, or starts again at offset 0 from a new `stat`: a file continued from a new revision would be made of two.

Each answer is one of these closed forms, never a mix of two, and every other failure is raised (section 9): a lost connection, a timeout, a cancelled call and a right refused in the middle of a read are never `unavailable` or `changed`.

`bytes` holds exactly `min(length, size - offset)` bytes, and one byte more or less is refused as `content-answer-unreadable`.
The size is in the request for that: only the object's end makes a shorter range right, so the host works out the count from the size it holds and takes no short range on the package's word.

- `size` and `offset` are non-negative safe integers and `offset` is below `size`, so an object of size 0 is stated and never read.
- `length` is 1 to `CONTENT_CHUNK_MAX_BYTES`, 4 MiB, and may reach past the object's end.
- A `version`, a `fileName` and a `mediaType` hold 1 to 1,024 characters and a `revision` 1 to 2,048 (`CONTENT_TEXT_MAX`), counted in UTF-16 code units.
- An `unavailable` is held to what a source part's is: not blank, and at most 1,000,000 characters (`SOURCE_CHARACTER_LIMIT`).

None of these texts is checked for its characters: a line break, another control character or a lone surrogate may be there, so the host cleans a text before it puts it into a header or anywhere else.
A `fileName` is never empty, also for an object whose key ends in a slash: the package answers the key's last segment that is not empty, and the whole key where there is none.
A package cuts a longer `fileName` itself: it shortens the part before the extension, so the extension stays, or the end of the name where it has no extension or one that does not fit, and never cuts between the two halves of a surrogate pair.
It answers null for a `mediaType` past its bound, and never cuts a `revision`, which would no longer lead back to its bytes.

`bytes` is a `Uint8Array`, a Buffer or a view into a larger buffer included.
The bytes are the host's from the answer on, so a package does not write to that memory again and answers fresh memory for each range.
The host copies them as it checks the answer and keeps no reference to the package's memory, so a package that breaks this cannot change bytes already checked.

The SDK holds no session to a policy here, as for `source` and `edit`: the host offers the call to no agent and no MCP client, and a package refuses it itself on a session opened with `policy.readOnly`.
A host that does not know `objects.content`, `hasContent` or `hasContentVersions` refuses the whole manifest, so a package states them only once the LibreDB Studio it runs in is released with an SDK that has them.

### A file put into an object store

`objects.upload` puts one file under an object's name, whole where it fits one part and otherwise in parts, each in a call of its own.
A kind whose objects take a file states `takesUpload`, `{ maxBytes }`, in the object model, and the package offers the call exactly where every engine of it states such a kind: the validator refuses either without the other (`object-upload-not-offered`, `object-upload-no-kind`).
An engine of such a package also states `safeguards.writePaths.objectUpload`, `gated` or `open`, which `policy.writeReach` sums in.
Leaving that path out is its one spelling of absent, and beside an offered call it is refused (`object-upload-path-absent`).

The package keeps nothing between two calls: what it must know again of an upload in parts it writes into the text its `begin` answers, which the host hands back with every later call.

| Action | Request, beside `path` and `kind` | Answer |
| --- | --- | --- |
| `look` | nothing more | `{ there: null }`, `{ there: { size, revision, replaced } }` or `{ refused }` |
| `whole` | `expected`, `mediaType`, `bytes` | `{ size, notices }`, `{ changed: true }` or `{ unconfirmed }` |
| `begin` | `expected`, `mediaType`, `size` | `{ upload }` or `{ changed: true }` |
| `part` | `upload`, `size`, `number`, `bytes` | `{ receipt }` |
| `finish` | `upload`, `expected`, `size`, `receipts` | `{ size, notices }`, `{ changed: true }` or `{ unconfirmed }` |
| `abort` | `upload` | `{ aborted: true }` |

Each request and each answer is one of these closed forms, never a mix of two.
A request outside its form, one with a key the form does not state among them, is refused before the call (`request-upload-value-refused`).
An answer outside its own is refused as `upload-answer-unreadable`, of a `whole` and a `finish` as `upload-write-answer-unreadable`, whose sentence says that the object may be stored all the same, and of a `begin` as `upload-begin-answer-unreadable`, whose sentence says that an upload may have been left open.

- `expected` is what the look answered of the target, `{ state: "absent" }` or `{ state: "revision", revision }`: the package puts it into the write as a condition where the engine can check one, and looks again right before the write where it cannot.
- A `whole` carries 0 to `UPLOAD_PART_BYTES` bytes, 8 MiB, and at most the kind's `maxBytes`.
- A `begin`, a `part` and a `finish` state the file's `size`, over `UPLOAD_PART_BYTES`, since a smaller file goes whole, and at most `maxBytes`, which is itself at most what `UPLOAD_PARTS_MAX` parts hold, 10,000 of them.
- A `part` holds exactly `min(UPLOAD_PART_BYTES, size - (number - 1) * UPLOAD_PART_BYTES)` bytes, which `uploadPartBytes` answers, so every part but the last is full and a short one is refused by name.
- `number` counts from 1 to the last part of `size`, and the host may send a part again whose answer it lost: the last one sent under a number counts.
- `receipts` holds one text for each part of `size`, in the parts' order.
- An `upload` and a `revision` hold 1 to 2,048 characters, a `mediaType` 1 to 1,024 or is null, a `receipt` 1 to 256, and a sentence, which is a `replaced`, a `refused`, an `unconfirmed` or one of at most 16 `notices` (`UPLOAD_NOTICES_MAX`), is not blank and holds at most 4,096 (`UPLOAD_TEXT_MAX`), all counted in UTF-16 code units.

A kind whose `maxBytes` is at most `UPLOAD_PART_BYTES` is sent `look` and `whole` alone (`request-upload-parts-not-stated`), so its package answers no other action.

A look answers `{ refused }` where the object takes no file, such as one whose name the engine cannot store or one of a connection whose own settings allow no write.
`changed` says only that the target is not what `expected` says and that nothing was written.
`{ size, notices }` says that the file is stored, and its `size` is exactly the bytes the request put: another count is refused with both, so a package that finds another size stored answers `unconfirmed` instead.
`{ unconfirmed }` says in one sentence that the write was sent and that its answer was lost or cannot be read, or that what is stored is not the file: the object may or may not be stored, and the reader looks before trying again.
Every other failure is raised (section 9), and an error a `whole` or a `finish` raises says that the write was not carried out, so a package never raises one for a write it sent and cannot vouch for.
A `begin` has no `unconfirmed`: a lost answer there is raised, and what it may leave is an open upload.
An abort answers `{ aborted: true }` also where the upload was gone already.

What follows a `finish` is the host's to send:

- After `changed` the parts are still there, since the package leaves them, and the host sends the `finish` again with what a new `look` answered, once the person agreed, or an `abort`.
- After a raised error the host sends an `abort`.
- After `unconfirmed` the host looks first; an `abort` of an upload that is gone answers `{ aborted: true }`.

A `whole` or a `finish` whose wait the host itself ended, by its deadline or because the person cancelled, is `unconfirmed` too, although no answer says so: the package may have sent it.

The host never sends a `whole`, a `begin` or a `finish` again by itself: a repeat whose first try succeeded would answer `changed`, which reads as nothing written.

None of these texts is checked for its characters: the package checks a `mediaType` before it sends it, and the host cleans a sentence before it shows it.

`bytes` is a `Uint8Array` over memory of a fixed size that no other thread shares: the request is refused where its buffer is shared, resizable or transferred away, since the count checked could then differ from the count written.
The host copies the bytes before the call and leaves them alone until the answer, so a package may keep a view until it answers and no longer, and neither writes to them nor transfers them away.
They may be a view into a larger buffer: a package that sends `bytes.buffer` instead of `bytes` would store what is beside the file.

The SDK holds no session to a policy here, as for `content` and `edit`: the host offers the call to no agent and no MCP client, and a package refuses every write itself on a session opened with `policy.readOnly` or with `policy.refuseWrites`, the connection's own read-only mode.
A host that does not know `objects.upload`, `takesUpload` or `objectUpload` refuses the whole manifest, so a package states them only once the LibreDB Studio it runs in is released with an SDK that has them.

### Transactional DDL refinement

A session's `open` refinement may state `transactionalDdl: "not-guaranteed"` to withdraw the guarantee that DDL participates in and can be rolled back with its enclosing transaction, including when the provider cannot reliably establish that guarantee.
`"not-guaranteed"` is the member's only admitted value; any other stated value, an accessor, or an explicit `undefined` is refused as `refinement-unreadable` at `/transactionalDdl` without invoking a getter or naming the value.
When `transactionalDdl` is absent, existing manifest behaviour remains unchanged, and absence does not independently assert that transactional DDL is guaranteed.
The member is withdrawal-only: it grants no capability that the manifest did not offer, and it leaves ordinary transaction support (`calls.console.transaction`) independent.
When it is stated, consumers must not promise DDL rollback based solely on static manifest declarations, though they may keep ordinary transactions offered unless `calls.console.transaction` is withdrawn separately.
Consumers read it by own data descriptor with `transactionalDdlNotGuaranteed` from `@libredb/provider-sdk/calls`.
A host that does not know `transactionalDdl` refuses the session's `open`, so a package states it only once the LibreDB Studio it runs in is released with an SDK that has it.

### The record

The entry's default export is the record `defineProvider(manifest, impl, functions?)` builds: `{ contract, manifest, impl }`, and `functions` where the package has a function table.
It is a plain frozen object with no class or brand, since several copies of the SDK may share the host's process.
`checkProviderModule` reads any value as such a record and answers every way it is not one (`DEFINITION_REFUSAL_RULES`); `defineProvider` throws them as a `ProviderDefinitionError`, and the host runs the same check with its own copy of the SDK.
Every key is read as an own data property: an accessor is refused without being called.

### The context

Every call gets a `CallContext`:

- `deadline`: one absolute time in epoch milliseconds that every step of the call consumes, and `signal`, which aborts at it or when the caller goes. A call is never started after either ended. A cleanup that follows a stopped call runs under a context of its own (`cleanupContext`).
- `env`: the variables `runtime.env` declares, read with `get`; any other name is refused before the host is asked. The SDK never reads `process`.
- `socketEgress`: the host's lookup. A package resolves every host it dials through it, and a refusal it raises is the host's, passed on unchanged. A context without it dials nothing.
- `readAllowance`: the billed-read allowance of the agent run or the call, where the host passes one; a package of an engine that bills its reads charges it before it sends a request.
- `studioVersion`: the host's version, where its build reports one.

`open` also gets the engine, the connection's fields as the host rewrote them (a tunnel's local end, an agent credential), the TLS settings, the egress decision, the trust material, the policy (read-only, writes refused, whether statements will be sent) and the optional pool, timezone, statement timeout, tunnel far end, admitted file and host paths, read roots and state directory.
Contexts and requests arrive deep-frozen; host services in the context are left as passed.

A package that signs its requests with AWS Signature Version 4 gives `sigV4Signer` in `@libredb/provider-sdk/net` the keys of the connection's fields, and the signer reads none from an environment variable, a file or a metadata address.
It refuses what it would sign wrongly with a `TypeError`, before anything is sent: a path with other than unreserved characters or with an empty segment, `.` or `..` in it, a query, and a body of the byte transport.

## 6. The function table

Some members of an engine declaration name a function instead of stating data.
`FUNCTION_TABLE_SLOTS` lists every such slot as a JSON Pointer relative to the engine.
The table is a plain record keyed by engine id and then by function name, and it is held to the manifest both ways: every name stated at a slot is an own function of that engine's table, and the table holds no other name and no undeclared engine.

A name at an SQL writing or migration DDL slot may be one of the host's shared functions, `SHARED_SQL_WRITING_FUNCTIONS` and `SHARED_MIGRATION_DDL_FUNCTIONS` in `@libredb/provider-sdk/sql`; such a name is never looked up in the table.
The host calls a table function on its server only, and holds the answer to the slot's form and bound where the SDK states one (`FUNCTION_ANSWER_FORMS`, `checkFunctionAnswer`).

### What a confirmation reader is told

The host hands a confirmation reader the statement and may hand it, as a second argument, the connection the statement would run on (`ConfirmationConnection`), so a write the connection refuses is refused in place of being asked about.
The host builds it with `confirmationConnection` of `@libredb/provider-sdk/calls`, and it arrives deep-frozen:

- `readOnly`: the connection's own read-only mode, which `open` gets as `policy.refuseWrites`, not as `policy.readOnly`.
- `seedId`: the id of the operator seed the connection came from, as `open` gets it, left out where it came from none.
- `fields`: the values of the fields the engine declares for itself (`connection.declaredFields`), in the form the open's `connection` holds them; a field the connection does not set is absent.
- `withheld`: the names of the declared fields left out of `fields`, whether or not the connection sets them, so a reader does not take a field it was not told for one that is not set.

It holds no secret.
`confirmationConnection` reads the declared fields alone, so no contract field is in `fields`: no user name, password, host or connection string.
It leaves out, and names in `withheld`, every declared field the host stores as secret, one whose class is `secret` and one whose looser class the host's grant does not list, and every host path field.

Told a connection, a reader answers what it answers without one, or a refusal: never fewer operations and never a lighter ask, nor a heavier one.
So a statement it refuses without a connection it refuses with every connection, in the same words or in others.
A refusal's sentence quotes no value of `fields`.
`checkConfirmationReader` finds any other answer as `changed-by-connection`.

The argument is optional on both sides.
A reader that takes the statement alone stays valid, and a host that does not know the argument hands the statement alone, so a reader answers without it what the statement says; no order of releases is needed.
A host that keeps a reading keeps it keyed by the statement, whether a connection was handed and the value of every member handed, never by the connection's id: a person told that writes are not allowed changes the field and runs the same statement again.
The reader's refusal stands in for the question only: the package still refuses the write itself when it runs.

### The values of columns

`agent.overlay.dialect.columnValues` lists what stands in the text columns that hold few different values, so a model can compare with a value as it is stored.
Its `compose` answers one statement, which reads the statistics the engine keeps and no table, and is handed the most different values a listed column may hold.
The statement answers one row for each column it lists, and lists nothing the session's account may not read.
It lists a column only where the statistics hold as many values as they count, each of them on more than one row.
So a value that stood on one row only when the statistics were read is never listed, and one that repeated can be, whatever it is, a person's name or address among them.
Statistics see a sample and are as old as the engine's last reading of the table, so a rare value can be missing, a deleted one can still be listed, and a host never shows a list as every value of its column.

Its `build` is handed that statement's rows and the same number, and answers a `Map` from each table's name to a `Map` from each column's name to its values, in any order.
Both names are the ones the catalog capture gives them, so the member stands only beside a capture (`column-values-without-catalog-capture`).
The whole answer is refused where it holds more columns than the statement answered rows, more values for a column than that number, a column with none, or a value of more than 1,024 characters (`COLUMN_VALUE_MAX_CHARACTERS`).

The host sends the statement only for a connection whose owner lets these values go to the model, and leaves the masked columns out of what it shows.
A host that does not know `columnValues` refuses the whole manifest, so a LibreDB Studio takes a package that states it only together with an SDK that has it.

## 7. Claims and grants

An engine's `policy` and `mcp` members state what the package asks for: its write reach, the agent credential form, whether MCP may expose its connections.
A claim is a request, not a permission.
The host grants an engine's claims from one place:

- for a package the host's own distribution ships, the engine's `grants` member in its manifest;
- for a package the host installed from the provider catalog and verified, the same member;
- for any other package, the grant rows the operator wrote into the providers lock with `providers lock --grants <file>`, keyed by the package's name, version and digest.

A row the operator wrote for an installed package takes the place of its manifest's `grants`, for every engine of the package.
On the host's own page and in its command, an update whose `grants` allow more than the version in use is applied only after an administrator allowed it; where the operator writes the set by hand, nobody is asked.
State in `grants` what the engine needs and no more: people read it, sentence by sentence, before they install the package.

Where no grant applies, every claim is read at its restrictive value, whatever the manifest asks.
A grant of SQL text or statement language claims names the digest of the reviewed grammar and language data, `grammarSha256` and `languageSha256`, and holds only while the engine declares exactly that text; `@libredb/provider-sdk/digests` computes both.

## 8. Values

A value that crosses a JSON boundary is written by the value codec, `encodeValue` and `decodeValue` in `@libredb/provider-sdk/values`.
JSON carries null, booleans, strings, finite numbers, arrays and plain objects; every other value is a tagged object whose own keys are exactly `$` and `v`:

| Tag | Value |
|---|---|
| `i64` | a `bigint` from -2^63 to 2^64 - 1 |
| `bytes` | a `Uint8Array` |
| `ts` | a valid `Date` |
| `nf` | `NaN`, `Infinity` or `-Infinity` |
| `obj` | a data object whose own keys are exactly `$` and `v` |

The domain is closed: anything else, and nesting past `MAX_VALUE_DEPTH`, is refused with a `ValueCodecError` naming the place, never the value.
Decoding is strict and canonical.

## 9. Errors

A package raises a classified failure with `providerError(kind, details)` from `@libredb/provider-sdk/errors`.
The kind is one of `PROVIDER_ERROR_KINDS`; the kinds only the host raises are `CORE_ERROR_KINDS`.
The details are the message and, where they apply, `engineCode`, `sqlState`, `outcome: "not-sent"` (only on a kind of `PROVIDER_NOT_SENT_KINDS`, when the statement cannot have reached the database), `reasonCode` on `execution-profile`, `fixStatement` on `authentication` and `position` on `query` or `refused-before-send`, each held to its pattern.
`offset-unsupported` is not one of `PROVIDER_NOT_SENT_KINDS`, because Studio answers it with the outcome `not-sent` for every package: raise it only before a request of the statement is sent.
A thrown value that carries no such record, or one whose record holds a member the host does not know, is read as an internal failure.

`position` is where the engine, or the package that refused the statement before sending it, places the fault in the execute request's `statement`, as the host sent it: from 1, in UTF-16 code units, one past the last at the end of the text.
A package whose engine counts another unit, such as characters or bytes, states the place in this one, and it states none where it can tell that the fault is in any other text, such as a statement of its own or the body of a routine the statement calls.
Where the host answers it, it is a place in the text the request gave the host: a fault in text the host added, or in a statement no request gave, has none, so a package accounts for neither.
It travels beside the record, under `PROVIDER_ERROR_POSITION_KEY`, a key of the global symbol registry, so a host that does not know it reads the failure as it did before and answers it without the position.
A host may know the position on `query` alone, and then answers a `refused-before-send` error without it.

Whether a client receives the package's words and the position is the engine's grant (`ownWords`); without it the client receives the host's sentence naming the error's code.

## 10. What a host refuses

A host does not start when a providers directory is missing, it or its lock cannot be read, or the lock is not in its format (`PROVIDER_LOCK_INVALID`): it names the lock and the rule and exits.

At boot, before any of the package's code runs, a host refuses a package whose:

- directory resolves outside the providers directory, holds a symbolic link or an entry that is neither a file nor a directory, or whose `runtime.entry` is not a regular file of it (`PROVIDER_PATH_OUTSIDE`);
- files do not match its lock entry (`PROVIDER_DIGEST_MISMATCH`);
- `package.json` name or version, or manifest engine ids or entry, differ from what its lock entry names (`PROVIDER_IDENTITY_MISMATCH`);
- engine id or package name is held by another package, as "Who holds a name" below says (`PROVIDER_ID_COLLISION`);
- contract is not the host's (`PROVIDER_CONTRACT_UNSUPPORTED`);
- manifest the validator refuses, or that names a query, editor or formatter language or a shared SQL writing function the host does not hold (`PROVIDER_SCHEMA_INVALID`);
- entry is not an ES module, or whose files include a TypeScript file (`PROVIDER_MODULE_FORMAT`);
- import closure leaves the package (`PROVIDER_LOAD_FAILED`);
- `grants` in the manifest of a package the host installed are not ones its grant register admits (`PROVIDER_RECORD_INVALID`);
- native addons, or a need for one, that the host does not admit there (`PROVIDER_NATIVE_UNSUPPORTED`).

Then it imports the entry and refuses a record whose import throws or passes its deadline (`PROVIDER_LOAD_FAILED`), whose manifest differs from the file, or that `checkProviderModule` refuses (`PROVIDER_RECORD_INVALID`).

Last, it reads every admitted package together with the host's own catalog, and refuses as `PROVIDER_CATALOG_CONFLICT` each package that, against the host's catalog or another admitted package, does one of these, unless it keeps the name as "Who holds a name" below says:

- serves the same engine id;
- states the same fence alias, or a fence alias that is another package's engine id;
- states a query dialect, a tab type or an editor language under the same name with another value; a name the host holds must be stated exactly as the host holds it;
- is granted a statement language the host holds or another engine is granted, or one whose MCP statement tool has the name of another's;
- states the same paste URL scheme, or a paste prefix that is a prefix of another package's or starts with it;
- states the same state directory name or environment variable.

So every name a package declares in these places is its own, unless it states a shared editor fact exactly as every other holder does.

A refused package serves no engine; the host logs the reason and keeps running.

At each call, a host refuses a request the session does not offer before the package is called, and an answer outside its form after.
Such a refusal is a `CallRefusalError` from `@libredb/provider-sdk/calls`, which carries its refusals as a frozen record under `CALL_REFUSAL_KEY`, a key of the global symbol registry, so a host reads it with `callRefusalRecord` whichever copy of the SDK threw it.

### Who holds a name

Where a package the host's own distribution ships and one it does not ship claim one name, the shipped one keeps it, and only the other one is refused.

A package the host installed from the provider catalog and verified takes the place of the shipped package of its name when its version is higher and it serves every engine of the shipped one.
Then exactly one of the two serves, and the installed one holds the names the shipped one held.
It yields to every other shipped package, and where it is refused the shipped one serves again.

Two packages the host ships that claim one name are both refused, and so are two it does not ship.
There is one exception: a package in the place of a shipped one keeps a name against a package the host does not ship that stands in no shipped one's place, and only that other one is refused.
Where two packages in the place of shipped ones claim one name, both are refused, and both shipped ones serve again.
Where a package the host ships states a shared editor fact, only a package that states it otherwise is refused.
LibreDB Studio 2.9.0 and older keep a shipped package only for an engine id and a package name; for every other name they refuse both.

A host may reserve the engine ids of its publisher's packages while no such package is present.
A LibreDB Studio whose `providers lock` takes `--reserved-engines` reserves the ids its packages had in the published catalog, `@libredb/provider-catalog`, when that release was made.
Its lock command refuses a package of another name that serves such an id, until the operator hands the id to that package with a row in the file `--reserved-engines` names.
A package cannot ask for this in its manifest, so choose an engine id the catalog does not list.

## 11. Conformance

`@libredb/provider-sdk/testing` holds what a package's own tests run against; the host never loads it:

- `serve(record)` frames every call as JSON through the value codec, with the host's request and answer checks, so a test calls the package as the host does;
- `checkRequestReader` and `checkConfirmationReader` hold a reader to never throwing, one answer per input and a time budget linear in the input, a confirmation reader told a connection also to the same answer or a refusal, and `runRequestReaderCheck` and `runConfirmationReaderCheck` run them in a bounded Node.js child process;
- `checkAgentReading` and `checkAgentCard` hold a curated reading and a recommendation card to what the host does with them;
- `memoryByteTransport` answers the byte transport of `@libredb/provider-sdk/net` with no socket.

The manifest validator refuses a curated reading whose tool takes a name of `AGENT_STUDIO_TOOL_NAMES`, or of `AGENT_RESERVED_TOOL_NAMES`, the names kept for tools Studio's agent may define later.

A package conforms when its manifest is admitted, `defineProvider` accepts its record, every offered call answers within its form under `serve`, and its claims are true of the engine it measured.
