# Google Cloud Spanner

This package has not been run against Google Cloud Spanner yet.
What this document says of the service was read in Google's documentation; what it says was measured was measured on Google's emulator 1.5.63.
`@libredb/provider-spanner` reads, writes and changes the schema of a Spanner database over Spanner's own API, gRPC, with a key you enter.
This page is about databases of the GoogleSQL dialect; most of it holds for both, and [spannerpg.md](spannerpg.md) says what is different in the PostgreSQL dialect.

## Which of the two types

The dialect is chosen when a database is made and never changes.
`gcloud spanner databases describe` names it, as `databaseDialect`.
Choose "Google Cloud Spanner" for GoogleSQL and "Google Cloud Spanner (PostgreSQL)" for PostgreSQL.
A connection of the wrong type is refused when it opens, with the name of the other one.

## Connection fields

| Key | What it does |
|---|---|
| `authMethod` | Connect to: Google Cloud, or an emulator without a sign-in. |
| `project` | The project ID. |
| `instance` | The instance ID. |
| `database` | The database ID, 2 to 30 characters. |
| `password` | A service account key or an authorized user's file, as its JSON text, or an access token. Google Cloud only. |
| `role` | Optional: the database role the sessions are made with, for fine-grained access control. |
| `host` | The host of the emulator. Emulator only. |
| `port` | The gRPC port of the emulator, `9010` where it is empty. Emulator only. |

- The credential is the one entered: no environment variable, no file of the `gcloud` tool and no metadata server of Studio's machine is read.
- A key goes to `oauth2.googleapis.com` alone, the token it gives to `spanner.googleapis.com` alone, both over TLS with the certificate checked.
  A key that names another token address is refused.
- An access token is used as it is and is not renewed; it lasts an hour at most.
- Other kinds of credential, such as workload identity federation and impersonation, are refused by name.
- An SSH tunnel is refused, since the package goes to Google's own address.

## Rights

| Role on the database | What it allows here |
|---|---|
| Cloud Spanner Database Reader (`roles/spanner.databaseReader`) | the tree, the sources and every query |
| Cloud Spanner Database User (`roles/spanner.databaseUser`) | writes and changes of the schema too |

Read in Google's [IAM reference](https://docs.cloud.google.com/spanner/docs/iam), and not tried: the emulator refuses no right.
The source of an object needs `spanner.databases.getDdl`; without it the tree still lists everything, and a foreign key of several columns is left out.
The panels need the right to read `SPANNER_SYS`.

## The editor

One statement runs at a time, of at most 1,000,000 characters; a `;` at its end is taken off.
Its first word decides how it is sent.

| Statement | How it runs |
|---|---|
| `INSERT`, `UPDATE`, `DELETE` | in a read-write transaction of its own, committed at its end |
| `CREATE`, `ALTER`, `DROP`, `GRANT`, `REVOKE`, `ANALYZE`, `RENAME` | as a change of the schema, waited for until it is done |
| `BEGIN`, `COMMIT`, `ROLLBACK`, `SET` and the like | refused, since no transaction spans two statements here |
| everything else | as a query, in a strong read-only transaction |

- A write with `THEN RETURN` shows its rows, at most 16 MiB of them; above that it is rolled back.
- A write that Spanner aborts because of another one is run again, three times at most.
  An aborted transaction has written nothing.
- **A lost answer.** Where the connection breaks while a write is committed, the same commit is sent once more, which commits nothing twice: measured, it gave the same timestamp.
  Where that is not answered either, the message says that the write may have been made: look before you run it again.
- A lost answer to a change of the schema is looked up by the change's own id, and the change is not sent again.
- In GoogleSQL, Studio asks before a `DELETE` and an `EXPORT DATA`, behind a hint too, and before an `INSERT OR UPDATE`, with or without the `OR`.
  It asks before every `CALL`, and behind a hint before `cancel_query` and `compact_all`.
  The word `DELETE` is looked for anywhere in the code, so a table defined with `ON DELETE CASCADE` and a column written `delete` without backticks ask as well.
- Partitioned DML, batches, stale reads, query plans and bound parameters are not offered.

**Pages.** Studio writes `LIMIT` and `OFFSET` into a query, so the next page runs the query again.
Rows without `ORDER BY` have no fixed order: a row can stand on two pages or on none.
A query that begins with `GRAPH` or ends in a pipe is sent as it is written, and reading ends at the page's limit.

**Where an error stands.** GoogleSQL names the line and the column, and the editor marks that place.

## What a stop leaves

Cancel, the time limit and a closed connection stop a statement, but for a change of the schema.
The package waits up to 9 seconds to learn what became of it, and says "cancelled" only where that is known.

| The stop finds | What is left |
|---|---|
| a query | The call is ended and its session deleted. By Google's documentation the query then ends in the background. |
| a write that runs | It is rolled back: nothing is written. Where the rollback is not confirmed the message says so; no commit is sent after a stop. |
| a commit on its way | Its answer is waited for. A write that is made is shown as made. Without an answer the message says that it may have been made. |
| a change of the schema | Spanner is asked to cancel it, and the message says "cancelled" only once Spanner states it so. |

The time limit and a closed connection do not cancel a change of the schema: it goes on in Spanner, and the message names its operation.
The emulator does not end the work of a cancelled call, so a rollback there waits until the statement is over.
Measured on the emulator: 80 stops of a write and 80 of a change of the schema in each dialect, with 20 ms on the way in each direction, each told as the database held it afterwards.

## Statements that are silent for long

While a call is open, the package pings the connection every 120 seconds.
A gRPC server with its default settings takes such a ping without data every five minutes and ends the connection after a few that come sooner.
On the emulator the longest silent statement that was answered took 415 seconds, and a longer one was ended after 594 seconds: "The server ended the connection while the call was silent."
Whether the service ends one at all has not been measured.
A query that is ended this way has changed nothing.
For a write the message says whether it may have been made.

## Sessions

A connection holds at most six sessions, four for statements and two for the tree and the panels, and makes them when they are needed.
`close` deletes them, but for the one of a statement whose end Spanner does not confirm within 9 seconds.
If Studio's process is killed, its sessions stay until Spanner drops them, which its documentation says is after about an hour without use.

## Tree and sources

Tables, views, property graphs, change streams, sequences, models and functions, at most 10,000 of a kind.
A table shows its columns, indexes and foreign keys; a source is the statement Spanner keeps for the object, for a table with its indexes.
The columns of a foreign key over several columns are paired as the DDL states them, in the order of the key.
A table interleaved in another shows that in its source alone.
Queues, roles, placements and locality groups are not in the tree; their DDL runs in the editor.
The source of a model or of a remote function names its address.

**Named schemas.** An object of a named schema stands in the tree as `sales.Orders`.
A click on such a table writes `` `sales`.`Orders` ``.
Studio's own "Generate Count Query" and its completion write `` `sales.Orders` ``, which Spanner does not find: put the two backticks at the dot by hand.

The queries of the tree stand in the query statistics of the database as every query does, and in the audit log where data access logs are on.

## Panels

The overview names the database, its dialect and whether it is the service or an emulator, and counts the tables and the indexes, those of the keys among them, with one query of the catalog.
The running queries come from `SPANNER_SYS.OLDEST_ACTIVE_QUERIES`, the slow ones from the last full hour of `SPANNER_SYS.QUERY_STATS_TOP_HOUR`.
They are the queries of everybody who uses the database, with their text.
Both were written from the documentation: the emulator has neither table, and the panels say so there.

## Read-only connections

Spanner's read-only transaction holds writes back, and the package adds a check of its own before anything is sent.

- A statement passes that begins with `SELECT`, `WITH`, `FROM` or `GRAPH` and holds no word of a write outside quotes.
- It may call the functions Google's pages list, as they stood on 2026-12-29, but for those that ask a model, move a sequence or belong to a write.
  Every other function is refused, a user's own among them, since it can be a remote one that sends its arguments over HTTPS.
  A function is known by its name; Google's documentation gives a user's own one a named schema, and a call with a schema other than Google's is refused.
- It may give the hints of Google's list; `LOCK_SCANNED_RANGES` is refused.
- `CALL`, `EXPORT DATA` and every change of the schema are refused.
- A second statement, an open quote and a character outside ASCII that is in no quote are refused.

**What it does not hold:** a view can call a model or a remote function, and only the view's name is in the statement.
For a guarantee use an account with the role Cloud Spanner Database Reader.

Agent mode and MCP are closed.

## What the values mean

Measured on the emulator.

| Type | Cell |
|---|---|
| `INT64` | a number, with every digit also beyond 2^53 |
| `FLOAT64`, `FLOAT32` | a number; `NaN`, `Infinity` and `-Infinity` as text. A `FLOAT32` of 0.1 shows as 0.10000000149011612 |
| `BOOL` | true or false |
| `BYTES` | bytes |
| `NUMERIC`, `STRING`, `DATE`, `INTERVAL`, `UUID`, `ENUM` | the text Spanner sent |
| `TIMESTAMP` | text, with its nanoseconds |
| `JSON` | text, so that a large number in it stays whole; Spanner orders its keys |
| `PROTO` | its bytes as base64 text |
| `ARRAY` | a list, a null inside it kept |
| `ARRAY<STRUCT<...>>` | a list of objects; of pairs of name and value where a name is missing or stands twice |

A column without a name is shown as `(No column name)`, the next one as `(No column name) (2)`.
A column of the type `TOKENLIST` cannot be read by a query and is left out of the statement a click writes.
In rows exported as `INSERT` statements bytes, `JSON`, `NUMERIC` and lists are written as texts, which need a cast or a literal of their type, such as `NUMERIC '1.5'`, before such a statement runs.

## Limits

| What | Most |
|---|---|
| Statements at once on a connection | 4 |
| Columns of a result | 10,000 |
| Cells of a result, those inside lists too | 3,000,000 |
| Text of a result | 256 MiB, two bytes for each character |
| One part of an answer | 32 MiB |
| A part of an answer and the row it goes on with | 96 MiB in memory, two bytes for each character |
| Rows a write returns | 16 MiB |
| Schemas; objects of a kind | 1,000; 10,000 |
| The DDL of a database | 32 MiB |
| A panel | 100 rows, 10,000 characters of a text |

A result above one of them fails with a message that says so.

## The emulator

```bash
docker run --rm -p 127.0.0.1:9010:9010 -p 127.0.0.1:9020:9020 \
  gcr.io/cloud-spanner-emulator/emulator@sha256:914500962181ddda88e9a9e4ab58dc2115abbe82920c82989a7e1def05f998a2
```

Choose "Emulator, no sign-in" and enter its host.
The package makes no instance and no database: make both first, with `gcloud` or the emulator's REST port.
The emulator is reached in plain text, no credential is sent to it, and it keeps everything in memory.
It checks no rights, takes no cancel, runs one read-write transaction at a time, has no query statistics and returns rows without an order in a mixed one.

## How it was checked

`bun run live:spanner` starts the emulator the manifest names and runs the built bundle against it under Bun and under Node.js, in both dialects.
With `SPANNER_LIVE_PROJECT`, `SPANNER_LIVE_INSTANCE`, `SPANNER_LIVE_DATABASE`, `SPANNER_LIVE_DATABASE_PG` and `SPANNER_LIVE_KEY_FILE` set, and after a "yes", it then asks the service what only the service can answer.
That part takes about 20 minutes on an instance that is billed for the time it exists, whether the script runs or not.
It makes tables named `libredb_live_*` in the two databases and drops them, also when it is ended by Ctrl-C; a second Ctrl-C ends it at once and names what to drop by hand.
The key goes to the checks over their standard input and into no file.
It has not been run.
Not measured: the sign-in, rights, the panels, the functions in the tree, how soon the service ends a stopped query, and a change of the schema that takes minutes.
