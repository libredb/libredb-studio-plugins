# DuckDB

`@libredb/provider-duckdb` connects LibreDB Studio to a DuckDB database file on the Studio server, or to an in-memory database.
It opens the database in Studio's own process through `@duckdb/node-api` and its native addon, one prebuilt addon per platform the manifest's `runtime.native` lists.

## Connection

The connection has one field, `database`: a path to a database file, or `:memory:`.
There is no host, port, credential or connection string.
Studio resolves the path and admits the file before the package is called; the package opens only the file it is handed (`ctx.admittedFile`), and an open handed none is refused.
The manifest does not offer an SSH tunnel, and its refusal sentence says how to clear one a stored connection still carries.
The manifest lists TLS modes, but the package reads none of them: it opens a file, not a network address.

Before the engine opens an existing path, the package checks it (`src/files.ts`, `src/driver.ts`):

- a path that exists and is not a regular file is refused, and so is a non-regular file in the place of the database's `.wal` siblings;
- a SQLite database file is refused with a sentence that says to open it with a SQLite connection, and any other file without DuckDB's header (`DUCK` at byte 8) is refused as not a DuckDB database file; in both cases the file is left unchanged;
- a missing file is created, and its folder is made one level at a time; it is written in DuckDB 2.0's storage format (`storage_version` tag `v2.0.0+`), which DuckDB releases before 2.0 cannot open, while an existing file keeps the storage version it has;
- an existing file this process cannot write, or whose directory it cannot write, is opened read-only, and a write on it is refused with that reason in front of the engine's words.

A platform whose native addon is not in the build is refused with a sentence that names the platform and the Studio image tags that ship the addon.

## What it supports

- The editor runs one statement per call with bound parameters, and a running statement can be cancelled: the cancel interrupts the session's connection.
- The end of a scope rolls back a transaction a statement left open; no transaction call is offered.
- Studio pages a SELECT itself (`LIMIT`/`OFFSET`), and the package sends each statement as it receives it.
- The object tree has two container levels, database and schema, and four kinds: table, view, macro and sequence; a table takes row writes, and the Source tab shows each kind's SQL.
- Maintenance: vacuum and analyze per table and over the whole database, and "Checkpoint Database" (`CHECKPOINT`, whole database only).
- Monitoring panels: overview, tables, indexes and storage.
  Performance, slow queries and sessions are not offered, since DuckDB has no `duckdb_queries()` or `duckdb_connections()`.
- The plan view runs `EXPLAIN (FORMAT JSON)` and renders DuckDB's JSON plan.
- Migration DDL writes create table, columns, indexes and drop table; adding or dropping a foreign key on an existing table is declined with a comment, since DuckDB's `ALTER TABLE` cannot do it.
- The agent and MCP may read through statements (`mcp.statementRead`), and the agent readings are table stats, index stats, storage and health.

## What it refuses

- A statement holding a non-breaking or other Unicode space outside a string is refused before DuckDB reads it, on the editor and on the agent's path, because DuckDB reads it as a space and Studio's readers do not.
- A maintenance operation other than vacuum, analyze and checkpoint is refused, and so is a checkpoint given a target.
- The `estimate-plan` mode of a read-only execute is refused.

### The agent's read-only handle

A session opened under the read-only policy opens the file with `access_mode: 'READ_ONLY'` and `enable_external_access: 'false'`, both fixed at open: a later `SET` cannot turn external access back on.
The engine then refuses every write to the database and every statement that reaches a file or the network outside the database's own files.
Before the engine, a statement guard (`src/read-only-guard.ts`) refuses by name `COPY`, `EXPORT`, `IMPORT`, `INSTALL`, `LOAD`, `ATTACH`, `DETACH`, `GLOB` and the file-reading table functions (`read_csv`, `read_parquet`, `read_json`, `read_text`, `read_blob` and the others it lists), each with a sentence saying why.
The guard is defence in depth; the engine option is the boundary.
The read-only handle never targets `:memory:`, which would be an empty database, and never creates a missing file.
Row, byte and time budgets refuse a result rather than cut it; the time budget is checked after the statement, since DuckDB has no statement timeout.

## Measured against a live server

No live test in this package measures a server; DuckDB runs in-process.
The integration tests under `tests/integration/` open real `:memory:` and on-disk databases through the package's own dependency `@duckdb/node-api` 2.0.1-r.1, with nothing mocked, and `tests/integration/duckdb-provider.test.ts` asserts the engine version `v2.0.1`.
The manifest's `compatibility` lists DuckDB 2.0.1 as tested.

## Security

- Every handle opens with `autoinstall_known_extensions`, `autoload_known_extensions` and `allow_community_extensions` off, so opening a connection, Test Connection included, fetches and loads no extension; a community extension cannot be turned back on inside a session (`tests/integration/duckdb-provider.test.ts`).
- The file's header is read before the engine opens it, because DuckDB still loads an already installed extension to attach a file it recognises, with both autoload options off.
- `access_mode: 'READ_ONLY'` alone is not a file system boundary: `COPY ... TO`, `EXPORT DATABASE`, `INSTALL`, `LOAD` and `read_text` succeed on such a handle, which is why the read-only handle also turns external access off.
- Studio reads the file access posture for this engine (the manifest's grant `readsFileAccessPosture`): the editor handle opens with external access off for every role but admin, for every role on a seed a non-admin role can use, and for an admin unless the server sets `LIBREDB_ADMIN_FILE_ACCESS=full`.
  The database stays writable on that handle (`tests/integration/file-access.test.ts`).
- A handle with external access off keeps its temporary files in a private directory made under the operating system's temp directory (mode 0700) and removed when it closes; if that directory cannot be made, the open is refused rather than given DuckDB's shared default.
- That posture is statement-level only: the database the connection names is still the connection's choice, so a denied handle still opens, reads and writes any DuckDB-format file the Studio process can access.
- An admin's editor handle keeps full file and network reach, so an admin DuckDB connection reaches whatever the Studio process can read; grant admin accordingly.
- DuckDB keeps one writer per file in a process: every read-write session on one file shares one database through DuckDB's instance cache (the grant `singleWriterFile`), and a read-write open of the same file under the other posture is refused while a writer holds it (`tests/integration/single-writer.test.ts`).
