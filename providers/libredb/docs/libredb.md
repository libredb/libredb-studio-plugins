# LibreDB

`@libredb/provider-libredb` connects LibreDB Studio to a LibreDB store: an embedded key-value file on the Studio server, opened in Studio's own process through the `@libredb/libredb` library the package bundles.
There is no server and no wire protocol.

## Connection

The connection has one field, `database`: the path of a `.libredb` file.
There is no host, port, credential or connection string.
Studio resolves the path and admits the file before the package is called; the package opens only the file it is handed (`ctx.admittedFile`), and an open handed none is refused.
The manifest does not offer an SSH tunnel, and its refusal sentence says how to clear one a stored connection still carries.
The manifest lists TLS modes, but the package reads none of them: it opens a file, not a network address.

What the open refuses (`src/session.ts`, `src/files.ts`):

- an empty `database`;
- `:memory:`, since LibreDB has no in-memory mode;
- a file in a directory that does not exist, also behind a symbolic link (the directory is not created);
- a path, or its `.lock` file, that exists and is not a regular file;
- a file that is not a LibreDB store, which is left untouched;
- a store that needs more memory than the server has left for LibreDB files, see [Memory](#memory).

The editor's open creates a missing file as a new store.

The library takes an exclusive `<file>.lock` beside the database and refuses a second open of a file already held.
So the package keeps one handle per file and serves it to every session of that file in this process (`src/handles.ts`, the grant `singleWriterFile`), also when one connection names the file and another a symbolic link to it or to its directory.
The operations profile opens an existing file read-only under that lock and never creates the file or its lock; while it holds the file, the editor's writable open is refused.

## What it supports

The editor speaks LibreDB's own command language (`libredbkv`), not SQL: one command on one line, in the forms `get <key>`, `put <key> <value>`, `delete <key>`, `prefix <p>` and `range <start> <end>` (end excluded).
The console runs the first line that is neither blank nor a `#` comment; a key or value holding a space is quoted.
`prefix` and `range` answer in pages, in the order of the keys: Studio shows the first 50 rows after a click in the tree and the first 500 of a command, and loads the next ones when asked.
A page is counted from the first key each time, so a row can come twice or be left out when somebody writes in front of it between two pages.
A value of more than 1 MB is shown as it is stored, and one of more than 32 MB is refused, since no page of Studio has room for it.
Studio counts a row as JSON text, where each quote and each backslash takes two characters, so it can refuse a smaller value that is full of them.
Keys are matched exactly, with no glob or wildcard.

- The object tree has no container levels and three kinds: a relational table and a document collection, both read from the file's catalog, and "Key Prefix", the keys grouped by their `:`-prefix.
  A table shows its columns, a nullable one marked as such, and a table and a collection show their indexes, a unique one marked as such.
- A table's row that lacks a nullable column is shown with null there, as the library reads it; the file stays as it is.
- `put` and `delete` on a row of a table or a document of a collection go through the library's own lens, so its schema, its unique indexes and its other indexes hold (`src/write.ts`).
  See [What it refuses](#what-it-refuses) for what that refuses; every other key is written as it is typed.
- The file's reserved internal catalog keys are left out of every view and every answer.
- Monitoring panels: overview, tables, indexes and storage.
  The tables panel counts keys per namespace and refuses to report counts when the scan passes 10,000 keys or 4 MB of names, since every count would be short.
  Where that scan stopped, the folder "Key Prefixes" in the tree and the overview's count of tables say how many keys it has seen.
  The indexes panel lists the indexes from the catalog; the library measures neither the size of an index nor how often it is used, so the size is "N/A" and the scans are 0.
- A tree click on a key grouping writes a `prefix` read of it, and Generate Command writes a commented sheet of runnable commands (`src/generators.ts`).
- The built-in sample "Sample (LibreDB)" is the asset `sample/sample.libredb`, pinned in the manifest by size and SHA-256; `tests/integration/sample-opens.test.ts` opens a copy of it.

## What it refuses

- Studio asks for confirmation before a `delete`, read with the package's own reader (`src/confirmation.ts`) on the line the console runs; `put` is not asked about.
- An unknown command, a command with too few arguments and a line with an unmatched quote are refused before anything runs.
- A `put` on a table or a collection is refused when the value is no JSON object, when it breaks the table's schema, when its primary key is not the one in the key, when a unique index has its value already, and when it holds a number that JavaScript would round.
  JSON is written in single quotes, `put users:1 '{"id":"1"}'`, since the console takes unquoted double quotes away.
  A table with a column type that LibreDB does not have, which versions before 0.4.0 recorded, takes no `put`; its rows can be read and deleted.
  Where an index is unique, a `put` is refused as well while any row beside it is no JSON, and the refusal names that key.
- A `put` or a `delete` on the library's own keys, its catalog and its indexes, is refused.
- No command makes, removes or repairs an index, and none filters or sorts by a field: that is the application's part, through the library.
  When something wrote past an index, a `put` that needs it is refused, and the refusal names the `createIndex` call that builds it again.
- Cancel, transactions, the Source tab, maintenance and the performance, slow query and session panels are not offered.
  The sessions panel answers a refusal saying why: an embedded file has no sessions to list.
- Migration DDL is refused: the engine has no SQL DDL.

### Agent mode and MCP

The agent and the MCP tool `run_libredb_read` may run reads only: `get`, `prefix` and `range`, one command on one line, at most 4096 characters (`src/command.ts`).
`put` and `delete` are refused by name before the file is opened, and so are a comment, a second line, an unknown command, wrong arguments and an empty `prefix`.
Each agent read opens the file on a handle of its own through the package's read-only file adapter (`src/read-only-file.ts`) and closes it after the read.
That handle takes no lock, so it opens beside the editor's writer and sees what it has committed; it opens the file read-only and refuses every write before any write call.
A missing file is refused, not created.
A result past the row or byte budget is refused, never cut, and the read stops there; a read that outruns the time budget is refused when it ends, since it runs on the server's thread and cannot be stopped midway.
The estimate-plan mode is refused: LibreDB has no query plan.

## Memory

LibreDB keeps every record of an open file in memory, and the package opens the file in Studio's own process.
A store that does not fit would end that process for everybody who uses it, so each open reads through the file before the library builds anything from it (`src/memory.ts`) and refuses a store that needs more than is left:

- each record takes about 600 bytes of Node's heap, whatever its size, and all open stores together get half of the heap;
- each key and each value of more than 64 bytes takes its length and about 200 bytes beside the heap, and all open stores together get half of the server's memory, or of the container's limit, for both.

An index has a record of its own for each row.
While the file opens it takes 8 MB more, or 4 MB and the longest commit, and up to 128 MB for values that the file still holds and that are overwritten or deleted.

Studio's container image takes half of the container's memory limit for the heap, so with a limit of 512 MiB that is about 245,000 records or about 140 MB of records of 1 KB, whichever comes first, and with 1 GiB about 470,000 records or 290 MB.
That is what opens.
An answer holds the rows of its page, not of the whole store.
A page can take up to 32 MB of text: 500 rows of 65 KB fill it.
Studio holds that text several times while it answers, and in twice the space where it has a character beyond Latin-1, as Turkish, Greek or Chinese text has.
With a memory limit of 512 MiB a few such pages, one after another, can end Studio, also where the LibreDB files hold no more than that one page.
Read a longer prefix or a closer range, or give the container 1 GiB.
What counts is what is live, and at most 128 MB of what is not: a file of 1 GB with 50 MB of live records of 1 KB opens with a memory limit of 512 MiB.
The refusal says what the store needs, reckoned from the part of the file that was read until it was too much, and the operator makes room with `--max-old-space-size` in `NODE_OPTIONS` for the first and with the memory limit for the second.
The editor's sessions share one open store; an agent's session and each of its reads open the file once more, and each counts.
What is written after the open is not counted until the file is opened again.

The open runs on the server's thread, so every user waits for it: 1 to 2 seconds for each 100 MB of the file, overwritten values included, and about 2 seconds for each million of short changes, deletes included.
The order in which the keys were written matters little: 300,000 records with random keys, as UUIDs are, open in 1 to 2 seconds.
The file keeps every value that was overwritten or deleted until an application calls the library's `compact()`; the package does not compact it itself.

## Measured against a live server

No live test in this package measures a server; LibreDB is an embedded library.
The integration tests under `tests/integration/` open real files through the package's dependency `@libredb/libredb` 0.4.0, and the manifest's `compatibility` lists LibreDB 0.4.0 as tested.

## Security

- Studio refuses its own storage and credential files as the target of a LibreDB connection before the package is called, as the manifest's grant reason for `statementRead` records; the package then opens only the admitted file.
- The agent's boundary is the read-only file adapter, not the command reader: a write the reader admitted would still fail with the file unchanged, since the adapter's one write path refuses before writing and recovery of a torn tail changes nothing on disk.
- The open checks the path and its `.lock` for a non-regular file before the library opens anything, and the read-only adapter checks the descriptor it opened again, so a named pipe put at the path cannot block the server's thread.
- The manifest records that the operations profile's open holds the file's exclusive lock until the handle has been idle for 30 minutes (`metadataReadChangesState`).
