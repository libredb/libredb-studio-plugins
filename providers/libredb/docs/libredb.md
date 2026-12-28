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
Keys are matched exactly, with no glob or wildcard.

- The object tree has no container levels and three kinds: a relational table and a document collection, both read from the file's catalog, and "Key Prefix", the keys grouped by their `:`-prefix.
- The file's reserved internal catalog keys are left out of every view and every answer.
- Monitoring panels: overview, tables and storage.
  The tables panel counts keys per namespace and refuses to report counts when the scan passes 10,000 keys, since every count would be short.
- A tree click on a key grouping writes a `prefix` read of it, and Generate Command writes a commented sheet of runnable commands (`src/generators.ts`).
- The built-in sample "Sample (LibreDB)" is the asset `sample/sample.libredb`, pinned in the manifest by size and SHA-256; `tests/integration/sample-opens.test.ts` opens a copy of it.

## What it refuses

- Studio asks for confirmation before a `delete`, read with the package's own reader (`src/confirmation.ts`) on the line the console runs; `put` is not asked about.
- An unknown command, a command with too few arguments and a line with an unmatched quote are refused before anything runs.
- Cancel, transactions, the Source tab, maintenance and the index, performance, slow query and session panels are not offered.
  The sessions panel and the index panel each answer a refusal saying why: an embedded file has no sessions to list and the library keeps no secondary index.
- Migration DDL is refused: the engine has no SQL DDL.

### Agent mode and MCP

The agent and the MCP tool `run_libredb_read` may run reads only: `get`, `prefix` and `range`, one command on one line, at most 4096 characters (`src/command.ts`).
`put` and `delete` are refused by name before the file is opened, and so are a comment, a second line, an unknown command, wrong arguments and an empty `prefix`.
Each agent read opens the file on a handle of its own through the package's read-only file adapter (`src/read-only-file.ts`) and closes it after the read.
That handle takes no lock, so it opens beside the editor's writer and sees what it has committed; it opens the file read-only and refuses every write before any write call.
A missing file is refused, not created.
A result past the row or byte budget is refused, never cut; a read that outruns the time budget is refused when it ends, since it runs on the server's thread and cannot be stopped midway.
The estimate-plan mode is refused: LibreDB has no query plan.

## Memory

LibreDB keeps every record of an open file in memory, and the package opens the file in Studio's own process.
A store that does not fit would end that process for everybody who uses it, so each open looks at the file before the library builds anything from it (`src/memory.ts`) and refuses a store that needs more than is left:

- each record takes up to 600 bytes of Node's heap, whatever its size, and all open stores together get half of the heap;
- the keys and values take about the size of the file beside the heap, and twice that while the file opens, and all open stores together get half of the server's memory, or of the container's limit.

Studio's container image takes half of the container's memory limit for the heap, so with a limit of 512 MiB that is about 245,000 records or about 100 MB of records of 1 KB, whichever comes first, and with 1 GiB about 470,000 records or 200 MB.
The refusal says what the store needs, and the operator makes room with `--max-old-space-size` in `NODE_OPTIONS` for the first and with the memory limit for the second.
The editor's sessions share one open store; an agent's session and each of its reads open the file once more, and each counts.
What is written after the open is not counted until the file is opened again.

The open runs on the server's thread, so every user waits for it: about 1 second for 100 MB of records of 1 KB, and about 6 seconds for 500 MB.
It takes much longer when the keys were written in random order, as UUIDs are: about 9 seconds for 200,000 records and 17 seconds for 350,000.
After an application has called the library's `compact()`, the file holds its records in key order and opens as fast as any other.
The file keeps every value that was overwritten or deleted until then, and the package does not compact it itself.

## Measured against a live server

No live test in this package measures a server; LibreDB is an embedded library.
The integration tests under `tests/integration/` open real files through the package's dependency `@libredb/libredb` 0.3.1, and the manifest's `compatibility` lists LibreDB 0.3.1 as tested.

## Security

- Studio refuses its own storage and credential files as the target of a LibreDB connection before the package is called, as the manifest's grant reason for `statementRead` records; the package then opens only the admitted file.
- The agent's boundary is the read-only file adapter, not the command reader: a write the reader admitted would still fail with the file unchanged, since the adapter's one write path refuses before writing and recovery of a torn tail changes nothing on disk.
- The open checks the path and its `.lock` for a non-regular file before the library opens anything, and the read-only adapter checks the descriptor it opened again, so a named pipe put at the path cannot block the server's thread.
- The manifest records that the operations profile's open holds the file's exclusive lock until the handle has been idle for 30 minutes (`metadataReadChangesState`).
