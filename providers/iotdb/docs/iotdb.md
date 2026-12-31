# Apache IoTDB

`@libredb/provider-iotdb` runs statements on Apache IoTDB and shows its devices, series and tables, over the native protocol of the server.
The package has been run against the standalone images of Apache IoTDB 1.3.7 and 2.0.12.

## The two connection types

A server of the 2.x line keeps data in two models that do not see each other's names, and each has a connection type of its own.

| Type | Id | What it shows | Servers |
|---|---|---|---|
| Apache IoTDB | `iotdb` | The tree model: paths such as `root.ln.wf01`, their devices and the series of each | 1.3 and 2.x |
| Apache IoTDB (table model) | `iotdbtable` | The table model: databases, tables and views | 2.x |

Data written as `INSERT INTO root.ln.wf01(time, status) VALUES (...)` is in the tree model; data written into a table made with `CREATE TABLE` is in the table model.
A connection of the table model to a 1.3 server is refused, and the sentence names the type to use instead.
[iotdbtable.md](iotdbtable.md) says what is different in the table model; the rest of this page holds for both.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The address of a DataNode. |
| `port` | Default `6667`. The REST port `18080` is not used. |
| `database` | Shown as Branch: the path the tree starts from, such as `root.ln`. |
| `user`, `password` | A user of IoTDB; both are required. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

Branch bounds the tree and no statement.
It holds no wildcard.

A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The server speaks TLS on the same port once `enable_thrift_ssl` is on.
IoTDB 2.0.12 also asks every client for a certificate once `thrift_ssl_client_auth` is on, and a client certificate with its key is given under TLS.
The server's certificate is checked against Host, through an SSH tunnel too.

## Times and zones

A time without a zone in a statement is read in the connection's time zone, UTC where none is set.
The server takes the offset the zone has on the day the statement runs, for every day of the year: with `Europe/Rome` in December, `2026-07-01T12:00:00` is read at `+01:00`.
Write the offset into the time where the zone changes its clock.
In the tree model UTC is written `2026-07-01T12:00:00+00:00`; its grammar takes no `Z`.

A time is shown in UTC with 3, 6 or 9 digits behind the second, by the precision of the server.
`SHOW CURRENT_TIMESTAMP` tells the server's own clock in milliseconds.
On a server with times of microseconds or nanoseconds 2.0.12 states them as such, and the time shown is one of 1970.

## What it supports

- A tree of every path with a device right below it, and the devices there.
  A device may lie below another, so the path of one can be a container too.
  A device is described by its time and its series; its source holds what the server says of each series, with the alias, the tags and the attributes, and of the device.
- Statements with their rows, a plan by `EXPLAIN`, and Cancel.
- Health, an overview, the statements that run now, and the storage of each database.

A path is written in one spelling: a node of letters, digits and `_` as it is, and any other in backticks.
Of more than 10,000 devices below one path 10,000 are listed, and the count says how many there are.
A server whose devices lie below more than 10,000 paths, or that has more than 1,000,000 of them, needs a Branch.

A size follows about a minute behind a write, what is still in memory is not in it, and with replication each copy is counted.
A user without rights over the system sees the version and the counts, and not the nodes.
On 1.3 such a user is not shown the statements that run.
Agent mode and MCP are closed.

## Statements

One statement is run at a time, and a text with code behind its `;` is refused.
A `;` at the end is not sent.
Each run has a session of its own.
`SET SQL_DIALECT` is refused, since the connection type decides the model.
No statement is sent a second time.
One that ends without an answer says that it may have been carried out, unless the package knows it as a read.

The tree model has no comments.
The editor reads `-- ` and `/* */` as comments all the same, so the package sends space in their place; every place the server names in an error still fits the text.
`--` with no space behind it is two minus signs to the server and a comment to the editor, so it is refused.

### What an empty result can mean

In the tree model a path or a series that does not exist is no error: the result is empty and has the column `Time` alone.
A user without the right to read the path sees the same.

### Writes

- An `INSERT` into the tree model with one value of a wrong type is refused with code 507, and the server has stored the other values of the row by then.
  Of an `INSERT` with several rows it has stored the other rows as well.
  The answer says that a part of it may have been stored.
- An `INSERT` into a path that does not exist makes the series, and the server gives a number the type `DOUBLE`.
  Make the series with `CREATE TIMESERIES` first where whole numbers past 9007199254740991 have to keep every digit.
- `DELETE FROM root.ln.**`, `DELETE TIMESERIES` and `DELETE DATABASE` take whatever their pattern matches, and none answers how much that was.
  Run `COUNT TIMESERIES root.ln.**` with the same pattern first.

### Pages

The text is sent as it was typed.
A later page runs the statement again and passes over the rows before it, so rows written in between move the page.
To look at rows far behind the first, a `LIMIT` with an `OFFSET` in the text is faster.

### Cancel

- A read whose rows are coming is ended by closing its result.
- Any other statement is ended with `KILL QUERY`, for which the package opens a second session.
  It finds the statement in `SHOW QUERIES` by 40 characters of space at the end of the text, which are new for each run, so it never ends the same statement of somebody else.
- An `INSERT ... SELECT` or a `SELECT ... INTO` that is ended keeps the rows it stored, a batch among them that the server was writing at that moment.
- On 1.3 only a user with the right `MAINTAIN` sees and ends statements, even their own.
  Another user is told so, and the statement runs until its time is over.
  On 2.x every user ends their own.
- A statement that finished before the cancel arrived is answered as finished.

## Read-only connections

The package reads the text itself and sends only what it knows as a read; everything else is refused before a connection to the server is opened.

- It begins with `SELECT`, `SHOW`, `COUNT` or `LIST`, or with `EXPLAIN` of a `SELECT`.
  A text with the word `INTO` in it is refused; write a node of that name in backticks.
- Every name with a parenthesis behind it is a word of the grammar in its place or a function in the package's list of reads.
  A name that came with a later version of the server counts only from that version on.
- The server lets a function be named as nearly every word of the grammar, so a text that could be read as a call of one is refused as well.
  Write `(a.*) IN (1, 2)` where a path ends in `*`, and put a `CASE` that stands inside another one in parentheses.
  `TAGS(...)` filters a list of series alone, as `TAGS(key) = 'value'` or `TAGS(key) CONTAINS 'text'`, with nothing beside it.
- A character outside the grammar, or a quote or comment without an end, is refused.

A read-only connection does not send `DATE_BIN`, a function of the UDF library or any other one a user installed.
Turn off Read-only in the connection's settings to run a text it does not send.

A user who may only read is made on the server, and the server then refuses a write as well.

```sql
CREATE USER reader 'Change-Me-1'
GRANT READ_DATA, READ_SCHEMA ON root.** TO USER reader
```

## What the values mean

- An `INT64` past what a JavaScript number holds is shown as text with every digit.
- `DATE` is text such as `2026-02-28`, and `BLOB` is bytes.
- `NaN` and infinity are shown as null, and the result says in which column.
- A column of a type the package does not know is null, and the result says so.
- A column name that comes twice gets a number behind it.

### Exports

Export a result as CSV or JSON.
An export as `INSERT` statements names the full paths as columns, and the server would make new series of those names.

## Limits

| What | Value | Constant |
|---|---|---|
| Bytes of a statement | `1048576` | `MAX_STATEMENT_BYTES` |
| Columns of a result | `10000` | `MAX_COLUMNS` |
| MiB of one part of a result | `64` | `MAX_PART_MIB` |
| MiB of one row, a series that is named again counted each time | `64` | `MAX_ROW_MIB` |
| MiB of all answers to one call for the tree, a source or a panel | `64` | `MAX_CALL_MIB` |
| Paths in the tree, and objects below one | `10000` | `MAX_LISTED` |
| Series or columns of an object | `5000` | `MAX_OBJECT_COLUMNS` |
| Devices in the source of a table | `1000` | `MAX_SHOWN_DEVICES` |
| Statements in the panel of those that run | `200` | `MAX_SESSIONS` |
| KiB of a server's text that are looked through before it is quoted | `64` | `MAX_READ_KIB` |
| Milliseconds for each step of opening a connection | `8000` | `STEP_TIMEOUT_MS` |
| Milliseconds for a call that is not a statement | `30000` | `CALL_TIMEOUT_MS` |
| Milliseconds for a stop | `10000` | `STOP_TIMEOUT_MS` |

The package asks for one row first and then for up to 100 at a time, so that a part stays near 1 MiB.

## Measured against live servers

`bun run live:iotdb` starts each version from its official image and checks the built bundle under Bun and under Node.js, then once more with TLS, a client certificate and times of nanoseconds.
It stops statements of up to six kinds, 80 of each, with a delay on the network, and looks at what the server then runs and holds.
It reads 1,500,000 rows and rows of 1 MB to the end, and lists 100,000 devices below one path.
Its `--capture-only` option writes the answers the tests replay.
Not measured: a cluster of several nodes, versions before 1.3.7, and TimechoDB.

## Security notes

- The password is sent once for each session, after the certificate was checked.
- A text of the server that holds the password in any form is not shown.
  The password IoTDB is delivered with is `root`, which every path begins with, so that one is not looked for.
- Test Connection warns where the user `root` still has the password IoTDB is delivered with.
