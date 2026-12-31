# Apache Ignite

`@libredb/provider-ignite` runs SQL on Apache Ignite 2 and shows its schemas, over the server's own port for thin clients.
The package has been run against the open source packages of Ignite 2.16.0 and 2.18.0.
GridGain 8, which is built on Ignite 2, connects in the same way, and the package has been run against its Community Edition 8.9.41.
Apache Ignite 3 has another protocol and is not supported, and neither is GridGain 9.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The address of one server node. |
| `port` | Default `10800`. The ports `47100` and `47500` join nodes to each other and are not used. |
| `database` | The dialog calls it Schema: where a table name without a schema is looked for, `PUBLIC` if empty. The name of a cache is the schema of that cache. Upper and lower case count. |
| `user`, `password` | Both, or neither where the server's sign-in is off. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.
A server whose sign-in is off takes any user and password without checking them, and Test Connection says so.

For TLS the server needs `sslEnabled` in its `clientConnectorConfiguration`, with an `sslContextFactory` of its own there or, with `useIgniteSslContextFactory`, the node's.
The Java in the official image of 2.16.0 makes no keys on an elliptic curve, so TLS works there with `-Djdk.tls.server.protocols=TLSv1.2 -Djdk.tls.ephemeralDHKeySize=2048` in `JVM_OPTS`.
With `sslClientAuth` it asks for a client certificate: fill in the certificate and its key.

A server that keeps its data on disk is inactive until an administrator activates it with `control.sh --set-state ACTIVE`.
The connection opens before that, no statement runs, and Test Connection and the health say what to do.

## The user's rights

The server's own sign-in has users and no rights to give them, so there is no user that may only read.
A read-only connection is therefore this package's doing alone, as described below.
It keeps a statement sent by mistake from changing something.
It is no protection against a person who looks for a way around it, so give such a person no connection to this server.
Agent mode and MCP are closed for the same reason.

## What it supports

- The tree: the schemas with their tables and views, and of each the columns, the primary key and the indexes.
  A schema with more than 10,000 objects of a kind is refused, with a sentence that says so.
  A type is shown as the server states it: GridGain 8.9.41 gives a `VARCHAR` without a length as `VARCHAR(2147483647)`, a `DECIMAL` without a precision as `DECIMAL(65535,32767)`, and a `VARBINARY` and a `BINARY(8)` as `VARBINARY(2147483647)`.
  GridGain states a column without a default as one with the text `null`, so a column whose default is that very text is shown there without one.
- A source: the settings of a table and of its cache, its columns and its indexes as JSON, since the server writes no `CREATE TABLE`; a view shows its query.
  `CREATE VIEW` came after 2.16.0, and GridGain 8.9.41 does not have it.
- Statements with their rows, a plan by `EXPLAIN PLAN FOR`, and Cancel.
- Health, an overview, the statements that run now, and the memory of each group of caches.
  A cache without a table is named in the storage panel and nowhere else, since no SQL reads it.

The figures of the overview, the running statements and the sizes are those of the node Host names, not of the whole cluster.
A table whose name or column name holds a double quote is listed, and the H2 engine does not find it in a statement.

## Statements

One statement is run at a time, and each run has a connection of its own.
A text with code behind its first `;` is refused, since the server's answer to two statements is not the same on every version.
`BEGIN`, `COMMIT` and `ROLLBACK` are refused: Ignite has no SQL transaction for a thin client.
No statement is sent a second time.
One that ends without an answer says that it may have been carried out, where it is not a read.
An `INSERT`, `UPDATE`, `DELETE` or `MERGE` that fails in its middle, at a key that is there already or a division by zero, keeps the rows it had changed before that, and the message says so.
Drop one table at a time: of a list, as in `DROP TABLE A, B`, only the first is dropped.

The server has two SQL engines, H2 and Calcite, and its configuration says which one reads a statement.
A server with both takes a hint behind the first word, as in `SELECT /*+ QUERY_ENGINE('calcite') */ * FROM CITY`; one without a list of engines, such as the official image, refuses the hint.
The package adds no hint.
Quotes and comments that the two engines read differently, such as `$$...$$`, `E'...'`, `/***/` and a hint with other signs in it than names, numbers and texts in single quotes, are refused.
So is a character that is not seen, such as a no-break space, where it stands outside of quotes and comments, and a `?`, for which the package sends no value.

### Pages

The text is sent as it was typed.
A later page runs the statement again and passes over the rows before it, so write `ORDER BY` where the order matters.
The server sends rows in parts of 128, and the package takes at most 64 MiB in one part.
Rows of more than 512 KB each can go past that: name fewer columns, or cut long ones with `SUBSTRING`.
Each part is asked for by itself, so an export over a slow link takes long: 500,000 rows are 3,907 questions, about 156 seconds where each takes 40 ms.

### Cancel

- A read whose rows are coming is ended by closing its connection.
- Any other statement is ended with `KILL QUERY` over its own connection, and the statement's own answer decides what is said.
- An `INSERT`, `UPDATE` or `DELETE` that was ended keeps the rows it had changed by then.
  With the Calcite engine a part it was just storing may still arrive a moment after the answer.
- The H2 engine may carry an `INSERT ... SELECT` to its end once its `SELECT` is done, whatever it is asked.
  Where the server does not answer within 10 seconds, the message says that the stop was not confirmed.
- A `CREATE INDEX` cannot be stopped: it goes on, and the message says so.
- A statement that finished before the cancel arrived is answered as finished.

## Read-only connections

The package reads the text itself and sends only what it knows as a read; everything else is refused before a connection to the server is opened.

- The statement is a `SELECT`, a `VALUES`, a `WITH` that ends in one of them, or an `EXPLAIN` of these.
- Every name with a parenthesis behind it is a word of the grammar in its place or a function in the package's list of reads.
  A name that only the Calcite engine has counts only where that engine reads the statement.
  `ROLLUP`, `CUBE` and `GROUPING SETS` behind `GROUP BY` are read there too, since the H2 engine has no such words.
  A name that came with a later version of the server counts only from that version on, since a cache can bring functions of its own under any free name.
  On a server that is not Apache Ignite 2, such as GridGain, no hint chooses an engine and the list is that of GridGain's own H2 engine: without the functions of the Calcite engine, `CHARINDEX` and `GETDATE`; the same list holds for a server whose version the package does not know.
  A name in quotes or behind a schema is never in the list.
  The Calcite engine takes a function that a cache brings before its own of the same name, and the package cannot tell the two apart: where such a cache has functions that write, do not rely on this mode.
- On a server that is not Apache Ignite 2, `DISTINCT ON` is refused too.
  A column named `GROUPS`, `PERCENT`, `RANGE`, `ROWS` or `TIES` takes quotes or its table's name there where an operator with a parenthesis follows it, as in `"RANGE" IN (1, 2)`.
- `FOR UPDATE`, `INTO` and `NEXT VALUE` in a read are refused.
- A type behind the number of `TOP` or `LIMIT`, as in `TOP 1::INT`, is refused, and so is a query in `CAST`, `CONVERT` or `TABLE` without parentheses of its own.
- A cast to `OTHER`, `OBJECT` or `JAVA_OBJECT` is refused, inside of another type too.
- A character outside the grammar, a quote or comment without an end, a number such as `1L` or `0x1F`, and a brace that opens anything but `{fn`, `{d`, `{t`, `{ts` or `{oj` are refused.

## What the values mean

- `DECIMAL` is shown as text with every digit, and so is a `BIGINT` past 9007199254740991.
- The server sends a date or a time as an instant in the time zone of its node.
  The package reads that zone and shows the words the server itself would print, so the time zone of the connection has no effect.
  A node that names no zone is read in UTC, and the result says so.
  The rules of a zone are those of Studio's own runtime: where the Java of the server has older ones, a time with its date can be shown some hours off, and a date alone is right.
- Before 15 October 1582 the words are those of the H2 engine, which counts in the Julian calendar.
  The Calcite engine counts in today's calendar there and sends nothing that tells the two apart, so its dates of that time are shown some days off.
- What is kept of a second is the engine's doing: H2 keeps nine digits, and Calcite keeps three on 2.18.0 and none on 2.16.0.
- The head of a result has no types, so a column has the type of its first value.
  A column without a value has none.
- A stored object, such as the `_VAL` of a cache, is shown as its size: `<OTHER, 46 bytes>`.
  Name its fields as columns to read them.
- `VARBINARY` and `BINARY` are bytes.
- `NaN` and infinity are shown as text, and the result says in which column.
- A column name that comes twice gets a number behind it.

## Limits

| What | Value | Constant |
|---|---|---|
| Bytes of a statement | `1048576` | `MAX_STATEMENT_BYTES` |
| Rows of one part of a result | `128` | `EDITOR_PART_ROWS` |
| MiB of one part of a result | `64` | `MAX_MESSAGE_MIB` |
| MiB of one answer to the tree, a source or a panel | `16` | `MAX_RESULT_MIB` |
| MiB of all answers to one such call | `32` | `MAX_CALL_MIB` |
| Columns of a table in the tree | `5000` | `MAX_COLUMNS_OF_TABLE` |
| Objects described at once, where the request names no number | `200` | `MAX_DESCRIBED` |
| Running statements in the panel | `200` | `MAX_SESSIONS` |
| KiB of a server's text that are looked through before it is quoted | `64` | `MAX_READ_KIB` |
| Milliseconds for each step of opening a connection | `8000` | `STEP_TIMEOUT_MS` |
| Milliseconds for a call that is not a statement | `30000` | `CALL_TIMEOUT_MS` |
| Milliseconds for a stop | `10000` | `STOP_TIMEOUT_MS` |

## Measured against live servers

`bun run live:ignite` starts the official image of each version and checks the built bundle under Bun and under Node.js: with each engine as the default, with Calcite alone, with the image's own configuration, with sign-in and storage on disk before and after activation, with TLS and with a client certificate.
It stops statements of five kinds, 80 of each, with a delay on the network, and compares what was told with what the server then holds.
It sends 6,000 random texts and compares what the package takes for one read with what the server does.
It reads 500,000 rows to the end and lists a schema of 1,000 tables.
Its `--capture-only` option writes the answers the tests replay.
On GridGain 8.9.41, with the configuration of its image, it opens a connection, reads a row of every type and the tree, stops a read, and holds what a read-only connection refuses there.
Not measured: a cluster of several nodes, sign-in, TLS and storage on disk on GridGain, its other editions, and versions other than these three.

## Security notes

- The password is sent once for each connection, after the certificate was checked.
- An error names the table, column, function or schema the server says is missing, or the column a value does not fit, and repeats neither the statement nor a value of it.
- A text of the server that holds the password in any form is not shown.
- Test Connection warns where the user `ignite` still has the password Ignite is delivered with.
