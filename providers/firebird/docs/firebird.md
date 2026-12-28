# Firebird

`@libredb/provider-firebird` connects LibreDB Studio to a Firebird server through the node-firebird driver over Firebird's wire protocol, node-firebird 2.28.0.
The engine's full declaration is the manifest, `libredb-provider.json`.

## Connection

The fields are `host`, `port` (3050 by default), `database`, `user`, `password`, `role` and `charset`.
A missing host, database or user, a port outside 1 to 65535, or a field that is not text is refused by name before anything is sent (`src/connection.ts`).
The database is the path of the database on the server, or an alias the server's `databases.conf` names; the server opens it on its own host.
`charset` is `UTF8` where it is left empty, and otherwise one the driver reads, in any letter case; any other is refused by name.
The package signs in with the SRP-256 authentication plugin, never the legacy one, which sends a weak hash of the password.
No other member of the connection reaches the driver.
An SSH tunnel may reach the server.

There is no TLS mode: wire encryption is the server's setting.
The driver meets the first plugin the server offers of ChaCha64, ChaCha and Arc4 that the runtime can run.
Bun's `node:crypto` has no `chacha20` cipher, so under Bun the driver leaves ChaCha64 and ChaCha out and a default server is met with Arc4; under Node.js, which Studio's image runs, it is met with ChaCha64.
A server whose wire encryption the driver cannot meet refuses the attach, and the package reports it as a connection failure (`isc_wirecrypt_incompatible`, or `isc_miss_wirecrypt` from a server that requires encryption, `src/errors.ts`); where the server offered only plugins the runtime cannot run, the refusal says so.

## What it supports

Firebird is not read-only: the manifest states `writeReach` open on every write path.
A statement is prepared and run as written, never rewritten, with its parameters bound by position.
A page is read from the statement's cursor, skipping its offset, so paging works on every statement that opens a cursor.
A result is read from the server as Studio asks for its rows (`src/session.ts`), so a large one takes no more memory than the page that shows it: the cursor stays open, with its attachment, until Studio closes the result.
A row's BLOBs are read one after another once the page comes to that row, and one larger than the page may be is refused with its column's name.
A running statement can be cancelled, and the editor's transaction controls hold a transaction across statements.

Values are read exactly: an exact numeric and a DECFLOAT as decimal text, a zoneless date, time or timestamp as the text the server stored, with all four fractional digits (`src/values.ts`).
A DECFLOAT's special value is answered as `NaN`, `Infinity` or `-Infinity`; the driver reads a signed or signalling NaN as `NaN`.
A `TIMESTAMP WITH TIME ZONE` is answered as its instant, and a `TIME WITH TIME ZONE` as its UTC time with `+00:00` written.
A value bound to a `TIMESTAMP WITH TIME ZONE` or `TIME WITH TIME ZONE` parameter is sent: a date as its instant, a text with the zone it names.

Firebird has no container level: every object is addressed by its name.
The tree lists tables, views, procedures, functions, triggers and sequences (`src/catalog.ts`).
A trigger sits under the table it fires on; a database or DDL trigger stands alone.
System objects and the routines of a Firebird package are not listed.
The Source tab shows what Firebird stores: a view's query, or a routine's or trigger's body, never a whole `CREATE` statement.
A table and a sequence have no source.

The panels are the overview, performance (the cache hit ratio since the database was opened) and active sessions (`src/monitoring.ts`).
Firebird publishes no server start time and no connection ceiling, so the overview shows uptime as N/A and the ceiling as 0.
A user who neither owns the database nor holds `MON_ANY_ATTACHMENT` sees only their own attachments.

Maintenance offers Set Index Statistics on a table, which recomputes the selectivity of each of its active indexes, and End Attachment, which deletes the attachment's row from `MON$ATTACHMENTS` (`src/maintenance.ts`).
End Attachment never ends the attachment it runs on or one of the engine's own workers.

## What it refuses

`COMMIT`, `ROLLBACK` and `SET TRANSACTION` are refused after the prepare and before the server runs them, since they would end the transaction Studio holds for the statement; use the editor's transaction controls (`src/guards.ts`).

Slow queries, table statistics, index statistics and storage are not offered, and a request for one is refused by name.

The manifest grants no agent execution, so agent mode and MCP run no statement on Firebird; `mcp.exposable` is stated, so a connection may be exposed to MCP for its schema.
The package still serves a read-only execute (`src/agent-read.ts`): each runs on an attachment of its own in a read-only transaction that is rolled back, a result past its row or byte budget is refused whole, and a plan estimate is refused, since the driver cannot ask the server for a plan.

## Measured against a live server

The package's unit and integration tests run against a stand-in of the driver (`tests/helpers/fake-driver.ts`).
The checks against a real server are hand-run, each with its instructions in its docblock: `tests/live/firebird-live-check.ts` (values, paging, refusals, cancel, the tree, sources, panels and maintenance), `tests/live/firebird-agent-boundary.ts` (whether a read-only run leaves any change another attachment can see, a sequence advanced by `GEN_ID` or `NEXT VALUE FOR` among them) and `tests/live/firebird-artifact-check.mjs` (the built package under Node.js and Bun).
They load `tests/fixtures/docker/firebird-init/` into a new database.
No result of them is recorded in the package; the manifest's `compatibility` names Firebird 5.0.4, the `firebirdsql/firebird` image, through node-firebird 2.28.0.

## Security

- The password is sent through SRP-256 only (`src/connection.ts`).
- The driver is handed an options object built from a fixed key list, so a connection field named like a driver option that loads code or reads a local file changes nothing.
- The driver takes no lookup, so the package asks the socket egress service Studio's host passes on each call for the host's address and hands the driver the checked address; an open handed no service dials nothing and is refused by name.
