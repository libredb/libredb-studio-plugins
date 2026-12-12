# Firebird

`@libredb/provider-firebird` connects LibreDB Studio to a Firebird server through the node-firebird driver over Firebird's wire protocol.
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
A server whose wire encryption the driver cannot meet refuses the attach, and the package reports it as a connection failure (`isc_wirecrypt_incompatible`, `src/errors.ts`).

## What it supports

Firebird is not read-only: the manifest states `writeReach` open on every write path.
A statement is prepared and run as written, never rewritten, with its parameters bound by position.
A page is read from the statement's cursor, skipping its offset, so paging works on every statement that opens a cursor.
A running statement can be cancelled, and the editor's transaction controls hold a transaction across statements.

Values are read exactly: an exact numeric as its decimal text, a zoneless date, time or timestamp as its wall time as text (`src/values.ts`).
The driver drops the fourth fractional digit of a zoneless time or timestamp, and reads a wall time inside a daylight saving gap of the time zone Studio's server runs in as the hour after it.
A `TIME WITH TIME ZONE` is answered as its UTC time with `+00:00` written.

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

Three statements are refused after the prepare and before the server runs them (`src/guards.ts`):

- a result with a DECFLOAT column, which the driver cannot decode; the refusal names the column and the CAST that reads it as text;
- a non-null value bound to a `TIMESTAMP WITH TIME ZONE` or `TIME WITH TIME ZONE` parameter, which the driver would send as the client's wall time labelled UTC; write a literal with its zone instead;
- `COMMIT`, `ROLLBACK` and `SET TRANSACTION`, which would end the transaction Studio holds for the statement; use the editor's transaction controls.

Slow queries, table statistics, index statistics and storage are not offered, and a request for one is refused by name.

The manifest grants no agent execution, so agent mode and MCP run no statement on Firebird; `mcp.exposable` is stated, so a connection may be exposed to MCP for its schema.
The package still serves a read-only execute (`src/agent-read.ts`): each runs on an attachment of its own in a read-only transaction that is rolled back, a result past its row or byte budget is refused whole, and a plan estimate is refused, since the driver cannot ask the server for a plan.

## Measured against a live server

The package's unit and integration tests run against a stand-in of the driver (`tests/helpers/fake-driver.ts`).
The checks against a real server are hand-run, each with its instructions in its docblock: `tests/live/firebird-live-check.ts` (values, paging, refusals, cancel, the tree, sources, panels and maintenance), `tests/live/firebird-agent-boundary.ts` (whether a read-only run leaves any change another attachment can see, a sequence advanced by `GEN_ID` or `NEXT VALUE FOR` among them) and `tests/live/firebird-artifact-check.mjs` (the built package under Node.js and Bun).
They load `tests/fixtures/docker/firebird-init/` into a new database.
No result of them is recorded in the package; the manifest's `compatibility` names Firebird 5.0.4, the `firebirdsql/firebird` image, through node-firebird 2.21.0.

## Security

- The password is sent through SRP-256 only (`src/connection.ts`).
- The driver is handed an options object built from a fixed key list, so a connection field named like a driver option that loads code or reads a local file changes nothing.
- The driver takes no lookup, so the package asks the socket egress service Studio's host passes on each call for the host's address and hands the driver the checked address; an open handed no service dials nothing and is refused by name.
