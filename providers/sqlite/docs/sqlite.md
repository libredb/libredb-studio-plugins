# SQLite

`@libredb/provider-sqlite` opens a SQLite database file on the Studio server, or an in-memory database, through the runtime's own `node:sqlite`.
It has no run-time dependency and imports no `bun:` module.

## Connection fields

The connection has one field, `database`: the path of a database file, or `:memory:` for an in-memory database.
The manifest accepts a connection string in its place; Studio removes a leading `file:` from it.
The package opens only the file Studio admitted for the connection, an absolute path or `:memory:`, and refuses an open that was handed none.
A path that exists and is not a regular file is refused before SQLite opens it, and so are its `-journal`, `-wal` and `-shm` files when one is not a regular file.
A file this process cannot write, or whose directory it cannot write, is opened read-only by the editor; the editor's open of a missing file creates it, and its folders one level at a time.
A writable file's open waits up to `SQLITE_OPEN_BUSY_TIMEOUT_MS` for another connection's lock while it sets its PRAGMAs (foreign keys on, WAL journal, `synchronous = NORMAL`), then sets the wait back to 0.
The manifest offers the TLS modes `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`, but the package never reads a TLS setting, so whichever mode is chosen changes nothing and nothing is encrypted by it.
The SSH tunnel is not offered: the file is on the Studio server, so there is nothing to forward to, and the manifest's refusal sentence tells the user to turn a stored tunnel off.

## Where a statement runs

`node:sqlite` is synchronous, so a file's statements run in a child process, started as `node -e` with its program inline.
Under Node the child is the running executable; under Bun it is a `node` found on `PATH`.
A cancel or a deadline kills the child, and the next statement starts a fresh one.
An in-memory database stays in Studio's process, since a child cannot share it, and so does a file when `LIBREDB_SQLITE_WORKER` turns the worker off.
Such a session states that its statements run on the host's thread and withdraws `console.cancel`.
Every value crosses to the child in the SDK's value codec, so a 64-bit integer past 2^53 and a BLOB keep their exact value.
Nothing is written to a log: when the child dies before answering, its last stderr text is in the failure's message.
The child's environment is exactly the names the manifest's `runtime.env` declares, read through the call's declared environment and never from the process:

| Name | Purpose |
|---|---|
| `LIBREDB_SQLITE_WORKER` | `0`, `false`, `no` or `off` (any case) runs a file's statements in Studio's own process, which a cancel cannot stop; unset or any other value runs the child |
| `LIBREDB_SQLITE_WORKER_TIMEOUT_MS` | a watchdog in milliseconds on every request to the child: an answer that has not arrived by then kills it; unset, or a value that is not a positive number, sets none |
| `PATH` | handed to the child, whose spawner resolves the `node` executable against it |
| `SYSTEMROOT` | handed to the child as `SystemRoot` on Windows, which the Node runtime needs to load its own libraries |
| `TEMP` | handed to the child on Windows, where SQLite places its temporary files |
| `TMP` | handed to the child on Windows, where SQLite places its temporary files |
| `TMPDIR` | handed to the child on POSIX, where SQLite places its temporary files |
| `HOME` | handed to the child on POSIX, which the Node runtime reads for its home directory |
| `USERPROFILE` | handed to the child on Windows, which the Node runtime reads for its home directory |
| `ELECTRON_RUN_AS_NODE` | handed to the child so a child of an Electron host, the VS Code extension's backend, starts as Node |

## What it supports

- The editor's execute honours `params` and `readOnly`; Studio writes the `LIMIT n OFFSET m` page, and the package sends each statement as it receives it.
- A result's columns carry the type SQLite declared where it declared one.
- Cancel kills the child of a file's session; the end of a scope rolls back a transaction a script left open.
- The tree has no container level and four kinds: table, view, index and trigger, a trigger under its table; a table takes row writes and a view does not.
- A table's detail lists the index SQLite builds for a `UNIQUE` or a non-rowid `PRIMARY KEY` constraint as that constraint's, and the Indexes folder lists the indexes a user created.
- The Source tab shows the definition SQLite stores in its schema table.
- Maintenance: `VACUUM` and `PRAGMA integrity_check` over the whole file, `ANALYZE` and `REINDEX` per table or over the whole file.
- Monitoring: the overview, tables, indexes and storage panels; per-table sizes come from `dbstat` where the runtime's SQLite has it.
- Agent mode and MCP read statements under the read-only open described below; MCP's read runs a SELECT (a WITH is fine), VALUES or EXPLAIN.
- The manifest's `sample` declares the "Sample (Employees)" database, `sample/employee.db`, with its SHA-256 digest and size; `sample/ATTRIBUTION.md` names its sources and its CC BY-SA 3.0 licence.

## Open Home Assistant's history

Home Assistant keeps its history in one SQLite file, `home-assistant_v2.db`, in its configuration folder.
There are two ways to open it, and an administrator adds the connection.

- **While it runs.**
  Mount the whole configuration folder read-only into Studio's container, for example `-v /path/to/homeassistant:/ha:ro`, and write `/ha/home-assistant_v2.db` in Database.
  A later read shows the newer rows, and a write is refused.
  Mount the folder and not the file alone: the newest rows stand in `home-assistant_v2.db-wal` beside it, and without the files beside it the database does not open.
  Studio has to run on the same machine: SQLite does not read a running database over a network share, so from another machine open a copy.
  Keep the `:ro`: without it, a Studio whose user may write the file can change the history of the running Home Assistant.
  The folder also holds the passwords of its integrations, which the administrators of this Studio can then read; where they should not, open a copy.
  After Home Assistant was stopped, the folder may not open until it runs again.
- **As a copy.**
  Stop Home Assistant, copy `home-assistant_v2.db` and, where it is there, `home-assistant_v2.db-wal`, and start it again.
  The second file holds the newest rows, and a copy without it does not say that they are missing.
  Put the copy into a folder Studio can write, such as `/app/data` in its container, where Studio's user (uid 1001 in its image) may read it.

What the tables hold:

- The name of an entity is in `states_meta`, and `states.entity_id` is empty.
- A time is a number of seconds since 1970 in UTC, in the columns that end in `_ts`; the older columns without `_ts` are empty, and so is `last_changed_ts` where it equals `last_updated_ts`.
- A state is text, `unknown` and `unavailable` included.
- `states` keeps 10 days unless `purge_keep_days` in Home Assistant's configuration says otherwise, and `statistics` holds one row an hour for each sensor with a `state_class`.

The last state of every entity:

```sql
SELECT m.entity_id, s.state, datetime(s.last_updated_ts, 'unixepoch') AS utc
FROM states s JOIN states_meta m USING (metadata_id)
WHERE s.state_id IN (SELECT max(state_id) FROM states GROUP BY metadata_id)
ORDER BY m.entity_id;
```

One sensor over the last day:

```sql
SELECT datetime(s.last_updated_ts, 'unixepoch') AS utc, CAST(s.state AS REAL) AS value
FROM states s JOIN states_meta m USING (metadata_id)
WHERE m.entity_id = 'sensor.living_room_temperature'
  AND s.state NOT IN ('unknown', 'unavailable')
  AND s.last_updated_ts > unixepoch('now', '-1 day')
ORDER BY s.last_updated_ts;
```

The same sensor by the hour, also for the time before the states that are kept:

```sql
SELECT datetime(t.start_ts, 'unixepoch') AS hour_utc, t.mean, t.min, t.max, t.sum
FROM statistics t JOIN statistics_meta m ON m.id = t.metadata_id
WHERE m.statistic_id = 'sensor.living_room_temperature'
ORDER BY t.start_ts;
```

A meter, such as an energy meter, has a `sum` there and no mean.

This was measured on 2027-01-01 with Home Assistant 2026.12.4 and the image of Studio 2.9.0; a later Home Assistant may change its tables.

## What it refuses

- An open handed no admitted file, and a path that is a directory, a named pipe, a socket or a device.
- The agent read-only profile on an in-memory database, with `PROFILE_UNSUPPORTED_TARGET`: a read-only open of an anonymous database is always empty.
- A read-only execute on a session not opened under that profile, and the estimate-plan mode.
- A read-only result past the row or byte budget, or past the call's deadline: it is refused, never cut.
- No transaction call is offered, and the performance, slow query and session panels are not offered.
- A maintenance operation other than the four above, and a panel other than the four above, each by name.

## Measured against a live server

The package records no live measurement: SQLite is a library, and `tests/integration/` runs against the `node:sqlite` of the runtime that runs the tests.
The manifest's `compatibility` names SQLite 3.53.4, the library carried by Node v24.22.1 and Bun 1.4.4.

## Measurements

| Constant | Value | What it bounds |
|---|---|---|
| `SQLITE_OPEN_BUSY_TIMEOUT_MS` | `2000` | the time an open's PRAGMAs wait for another connection's lock |

## Security notes

- A session opened under the agent read-only profile opens the file with SQLite's own read-only open, so a write is refused by the engine and a missing file is never created.
- It also sets `PRAGMA query_only`, reads it back at the open and sets and reads it again before every read-only statement, since a statement can turn it off; it refuses a write to any file, `VACUUM INTO` included.
- Each read-only statement is compiled as one statement, so a statement that turns `query_only` off and a write never travel in one call.
- A session whose caller is denied file access is confined to its own database: SQLite's authorizer refuses `ATTACH` of another file, `VACUUM INTO`, and the PRAGMAs `temp_store_directory` and `data_store_directory`, whatever form the file name is written in.
  Studio gives an administrator full access where the server sets `LIBREDB_ADMIN_FILE_ACCESS=full`.
  A plain `VACUUM`, temporary tables and `ATTACH ':memory:'` keep working, and the child that replaces a killed one is confined again.
  This needs Node.js 24.10 or later, whose `node:sqlite` has `setAuthorizer`; on an earlier one the open is refused, and a caller with file access is served as before.
- The manifest's grants still refuse a caller who may not open a database file by its path, with "SQLite connections require an administrator": Studio reads that grant before the provider is built.
- Studio refuses a path that names its own storage or credential files, by real path and file identity, before the package is called, and hands the package the absolute path it admitted; the package reads no other path.
- The child process gets only the declared environment, so a secret in Studio's environment never reaches it.
