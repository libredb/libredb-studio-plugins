# TDengine

`@libredb/provider-tdengine` runs SQL on TDengine and shows its databases, over the WebSocket of taosAdapter, the HTTP service every server brings.
The package has been run against the open source packages of TDengine 3.3.8.8 and 3.4.4.2.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The machine taosAdapter runs on, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `6041`. The native port `6030` is not used. |
| `database` | The database a table name without one is looked for in. The tree shows every database either way. |
| `user`, `password` | A user of TDengine; both are required. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

An address has no path: a taosAdapter that a proxy serves under one is not reached.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The open edition has no TLS of its own, so TLS needs a proxy in front of it.
The certificate is checked against the host it is for, through an SSH tunnel too, and a redirect is not followed.

A text with a time and no zone, such as `'2024-07-01 12:00:00'`, is read in the connection's time zone, UTC where none is set.
The zone is a name of the tz database, such as `Europe/Rome`.
An offset such as `+03:00` is refused, since the two tested versions read it differently.
A name the server does not know is refused as the connection is opened.

## The user's rights

The open edition has no rights to grant or take away, so it has no user that may only read.
A read-only connection is therefore this package's doing alone, as described below.
A user made with `SYSINFO 0` sees the databases and tables; the figures the server keeps from that user are left out of the panels.

## What it supports

- The tree: the databases by name, each with its supertables, subtables, tables, streams and topics.
  A subtable stands beside its supertable, since a statement names it `database.subtable`.
  Of more than 10,000 subtables the first 10,000 by name are listed, and the count says how many there are.
- A column that is a tag has `TAG` behind its type.
  A supertable shows no key, since a time is unique only within one subtable.
- A source: the definition as the server writes it, what the server's own tables say of the object, a subtable's tags, and the first 1,000 subtables of a supertable with their tags.
  A stream and a topic are shown as the statement each was made with; that of a topic may be cut by the server.
- Statements with their rows, a plan by `EXPLAIN`, and Cancel.
- Health, an overview, the statements that run now, and the storage of each database.
  The server cuts the text of a running statement at 2,048 bytes.
  The server renews its list of them every few seconds, so one that just began may be missing and one that ended may still stand there.

A database that another client has just made appears in counts over all databases only after some seconds.
Agent mode and MCP are closed.

## Statements

One statement is run at a time.
TDengine runs the first statement of a text and answers that one alone, so a text with code behind its first `;` is refused.
A NUL character is refused for the same reason.
Each run has a session of its own, so `USE`, `SET TIMEZONE` and `SET FIRST_DAY_OF_WEEK` would not hold for the next one and are refused: write `database.table`, or fill in `database`.
For the same reason no transaction spans two runs.
No statement is sent a second time.
One that ends without an answer on a connection that writes says that it may have been carried out.

The server tells a failure behind the first rows with its code only over the WebSocket, which is why the package uses it: a result that ends early is an error and never looks whole.

### Pages

The text is sent as it was typed.
A later page runs the statement again and passes over the rows before it.
Without `ORDER BY` the server may answer the rows in another order each time, and rows written in between move the page, so write `ORDER BY` where the order matters.
To look at rows far behind the first, a `LIMIT` with an offset in the text is faster.

### Cancel

- A read whose rows are coming is ended by closing its session.
- Any other statement is ended with `KILL QUERY`, for which the package opens a second session and looks the statement up in `performance_schema.perf_queries`.
  This takes up to about three seconds, since the server lists a statement only some time after it began.
- An `INSERT ... SELECT` that is ended keeps the rows it had stored.
- On 3.4.4.2 only an administrator may end a statement, even one of their own.
  Another user is told that the statement may still run.
- A statement that finished before the cancel arrived is answered as finished.

## Read-only connections

The package reads the text itself and sends only what it knows as a read; everything else is refused before a connection to the server is opened.

- The statement starts with `SELECT`, `SHOW`, `DESC` or `DESCRIBE`, or is an `EXPLAIN` of a `SELECT`.
- Every name with a parenthesis behind it is a word of the grammar or a function in the package's list of reads.
  A name that came with a later version of the server counts only from that version on, since an older server may have a function a user installed under it.
  A name in backticks is never one of the server's own functions, so a call of one is refused.
  A function installed on the server is not in it, and neither are those that ask a service beside the server (`FORECAST`, `IMPUTATION`, `ANOMALYCHECK`, `DTW`, `DTW_PATH`, `TLCC`), `RAND`, and those that make one-time passwords.
- A character outside the grammar, or a quote or comment without an end, is refused.

## What the values mean

- A whole number past what a JavaScript number holds, a `DECIMAL` and a time are shown as text with every digit.
- A time is shown in UTC with 3, 6 or 9 digits behind the second, by the precision of the database.
  On 3.3.8.8 a `UNION` of databases with different precision states one precision for all its rows, so a time of another precision among them may be shown as a number or as another time: read such databases one by one.
- `VARBINARY`, `BLOB`, `MEDIUMBLOB` and `GEOMETRY` are bytes, a geometry in WKB.
  An SQL export writes them as `X'00ff'`, and TDengine takes `'\x00ff'`, so such an export has to be changed before it is run there.
- A tag of type `JSON` is text, and the server itself keeps its numbers as doubles.
- `NaN` and infinity are shown as null, and the result says in which column.
- A column of a type the package does not know is null, and the result says so.
- A column name that comes twice gets a number behind it.

## Limits

| What | Value | Constant |
|---|---|---|
| Bytes of a statement | `4194304` | `MAX_STATEMENT_BYTES` |
| Columns of a result | `10000` | `MAX_COLUMNS` |
| MiB of one part of a result's rows | `64` | `MAX_BLOCK_MIB` |
| MiB of any other message | `4` | `MAX_TEXT_MIB` |
| MiB of one answer to the tree, a source or a panel | `16` | `MAX_RESULT_MIB` |
| MiB of all answers to one such call | `32` | `MAX_CALL_MIB` |
| Objects of one kind in the tree | `10000` | `MAX_LISTED` |
| Subtables in a source | `1000` | `MAX_SUBTABLES` |
| KiB of a server's text that are looked through before it is quoted | `64` | `MAX_READ_KIB` |
| Milliseconds for each step of opening a connection | `8000` | `STEP_TIMEOUT_MS` |
| Milliseconds for a call that is not a statement | `30000` | `CALL_TIMEOUT_MS` |
| Milliseconds for a stop | `10000` | `STOP_TIMEOUT_MS` |

The server sends a result in parts of its own size: 400 rows of 60,000 bytes came in one part of 24 MB.

## Measured against live servers

`bun run live:tdengine` downloads the open source package of each version, checks its sum, runs it in a container and checks the built bundle under Bun and under Node.js.
It stops statements of four kinds, 80 of each, with a delay on the network, and compares what was told with what the server then holds.
It reads 5,000,000 rows to the end and lists a database of 100,000 subtables.
Its `--capture-only` option writes the answers the tests replay.
Not measured: the Enterprise edition, TDengine Cloud, a cluster of several nodes, and versions before 3.3.8.8.

## Security notes

- The password is sent once for each session, after the certificate was checked and the server took the WebSocket.
- A text of the server that holds the password in any form is not shown.
- Test Connection warns where the user `root` still has the password TDengine is delivered with.
