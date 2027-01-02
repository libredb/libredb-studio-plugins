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

- The editor runs one text per call with bound parameters.
  Of a text of several statements the first that has rows is answered, or the last where none has; bound values are the last statement's, and it is then the one that answers.
  A text with a statement DuckDB cannot read is refused before any of it runs.
- A result is read from the engine as Studio asks for its rows (`src/run.ts`), so a large one takes no more memory than the page that shows it.
  Where the lists, structs, maps, unions and `VARIANT` documents of a row have more than 250,000 items together, however short they are, the row shows them as their JSON text, and the result says in which columns.
  Nothing of them is left out, and a row that is too large for a page is refused as any other.
  A query that ends its text is stopped where the reading stops; every other text runs to its end, whatever part of its rows is read.
  So does a query whose text holds a word such as `INSERT` or `COPY`, in a string or a comment too, because a `WITH` can write.
- The statements of a session run one after the other, so one waits while the rows of the one before it are still being read.
- A statement can be cancelled while it runs and while it waits.
- A transaction that a text leaves open is its scope's, which is one request of Studio: the end of the scope rolls it back.
  Until then the texts of other scopes on the session wait, so none of them runs inside it and is undone with it.
  No transaction call is offered.
- Studio pages a SELECT itself (`LIMIT`/`OFFSET`), and the package sends each statement as it receives it.
- The object tree has two container levels, database and schema, and five kinds: table, view, macro, sequence and trigger (attached to its table); a table takes row writes, and the Source tab shows each kind's SQL.
  DuckDB regenerates table, sequence and trigger DDL without schema qualification when created unqualified (for example a trigger created after `USE s2` reads back as `ON orders`), so running the shown statement verbatim from another schema targets that schema rather than the original one.
- Maintenance: vacuum and analyze per table and over the whole database, and "Checkpoint Database" (`CHECKPOINT`, whole database only).
- Monitoring panels: overview, tables, indexes and storage.
  Performance, slow queries and sessions are not offered, since DuckDB has no `duckdb_queries()` or `duckdb_connections()`.
- The plan view runs `EXPLAIN (FORMAT JSON)` and renders DuckDB's JSON plan.
  An `EXPLAIN ANALYZE` written in the editor shows two steps on top of its plan, `Execute` and `Explain Analyze`, because each statement runs as a prepared one.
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
Row, byte and time budgets refuse a result rather than cut it.
The read stops with the first row past the row or the byte budget; DuckDB has no statement timeout, so Studio cancels a statement whose time is over, and one that ended just after it is refused.

## Memory

DuckDB runs in Studio's own process, so what it takes is taken from everybody who uses the server.
All the DuckDB databases that are open in the process share one part of the server's memory, which is the container's limit or the machine's (`src/memory.ts`): half of it less 160 MiB, or an eighth where that is more.

| Memory of the server | For all DuckDB databases |
|---|---|
| 512 MiB | 96 MiB |
| 1 GiB | 352 MiB |
| 2 GiB | 864 MiB |
| 4 GiB | 1.8 GiB |

- The databases at work share it in equal parts, so one that works alone has all of it.
  The sessions that write one file share one database and its part, so while a statement of one fills it, those of the others may find no room.
- An idle database gives way as soon as another begins to work, and a second after its last statement where none does: it drops what it cached of its files, and reads that again for the next statement.
  What it has in memory alone, an in-memory table or what a checkpoint has yet to write into the file, it keeps.
  Beside others at work it keeps no more of that than an equal part, and the rest goes to its temporary directory.
- A statement that needs more than its part fails with DuckDB's "Out of Memory Error", and the message says what the server gives; `SET preserve_insertion_order = false` can make a page need less, and `SET threads = 1` a sort.
- A database computes with one thread for each 32 MiB of the shared part, and with no more than the process has processors.
- A `SET memory_limit` in a session holds for the statements sent together with it: once the database gave way, its next statement has the server's part again.

What the shared part does not count:

- each open database takes 7 to 15 MiB of its own, more with more threads, until Studio closes its session;
- the values of a result on their way to Studio, up to three times 2,048 rows, which is 120 MiB where a row holds 20 KB;
- DuckDB holds the rows of `INSERT ... RETURNING`, `CALL`, `EXECUTE` and `PIVOT ... ON` whole before the first of them is read;
- the values that functions build inside one row, such as a list of a million numbers.

DuckDB reads up to 2,048 rows of a table at once, and gathers the rows of a `LIMIT` before it answers the first of them, so a page of large values needs a large part.
A page of 500 rows opens on a server of 512 MiB where a row holds up to 17 KB, and on one of 1 GiB up to 65 KB; the same table read without a `LIMIT`, or with `SET preserve_insertion_order = false`, needs less.
Give Studio 1 GiB where about ten people read large results at the same time, or where tables have rows of 20 KB and more.
With 512 MiB the first leaves little room to spare, and full pages of such rows do not fit beside other large results.

### When DuckDB gives a database up

After a failure it cannot undo, such as a commit that ran out of memory, DuckDB refuses every statement on that database until nobody has it open.
The package then closes it for all its sessions and opens it again.
A file comes back with all that was committed; an open transaction is rolled back, and the settings, temporary tables and attached databases of its sessions are gone.
An in-memory database comes back empty.
The statement that failed says so, and so does the next one of every other session; no statement is sent twice.
A statement that was stopped says whether it can be sent again as it is, or may have written before that.

## Measured against a live server

No live test in this package measures a server; DuckDB runs in-process.
The integration tests under `tests/integration/` open real `:memory:` and on-disk databases through the package's own dependency `@duckdb/node-api` 2.0.1-r.2, with nothing mocked, and `tests/integration/duckdb-provider.test.ts` asserts the engine version `v2.0.1`.
The manifest's `compatibility` lists DuckDB 2.0.1 as tested.

## Security

- Every handle opens with `autoinstall_known_extensions`, `autoload_known_extensions` and `allow_community_extensions` off, so opening a connection, Test Connection included, fetches and loads no extension; a community extension cannot be turned back on inside a session (`tests/integration/duckdb-provider.test.ts`).
- The file's header is read before the engine opens it, because DuckDB still loads an already installed extension to attach a file it recognises, with both autoload options off.
- `access_mode: 'READ_ONLY'` alone is not a file system boundary: `COPY ... TO`, `EXPORT DATABASE`, `INSTALL`, `LOAD` and `read_text` succeed on such a handle, which is why the read-only handle also turns external access off.
- Studio reads the file access posture for this engine (the manifest's grant `readsFileAccessPosture`): the editor handle opens with external access off for every role but admin, for every role on a seed a non-admin role can use, and for an admin unless the server sets `LIBREDB_ADMIN_FILE_ACCESS=full`.
  The database stays writable on that handle (`tests/integration/file-access.test.ts`).
- A handle with external access off keeps its temporary files in a private directory made under the operating system's temp directory (mode 0700), which the sessions that write one file share and which goes with the last of them; if that directory cannot be made, the open is refused rather than given DuckDB's shared default.
- That posture is statement-level only: the database the connection names is still the connection's choice, so a denied handle still opens, reads and writes any DuckDB-format file the Studio process can access.
- An admin's editor handle keeps full file and network reach, so an admin DuckDB connection reaches whatever the Studio process can read; grant admin accordingly.
- DuckDB keeps one writer per file in a process: every read-write session on one file shares one database through DuckDB's instance cache (the grant `singleWriterFile`), and a read-write open of the same file under the other posture is refused while a writer holds it (`tests/integration/single-writer.test.ts`).
