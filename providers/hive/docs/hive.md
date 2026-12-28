# Apache Hive and Apache Impala

`@libredb/provider-hive` connects LibreDB Studio to Apache Hive, Apache Impala and Apache Kyuubi through HiveServer2's Thrift service.
It was measured on Apache Hive 4.2.1, Apache Impala 4.5.3 and Apache Kyuubi 1.13.0 with Spark 3.5.9.

There are two connection types: `hive`, for Hive and for Kyuubi, and `impala`.
A server of the other type is refused at open, with the type to choose.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server's host. |
| `port` | Default `10000` for `hive` and `21050` for `impala`; Kyuubi listens on `10009`. |
| `thriftTransport` | `binary`, the default, or `http`, for a server or a gateway that serves Thrift over HTTP: usually port `10001` on Hive, `10010` on Kyuubi and `28000` on Impala. |
| `apiPath` | The path of the HTTP endpoint without its first slash; default `cliservice`. |
| `thriftAuth` | `password` sends a user and a password, `none` is for a server set to `NOSASL`; the default is `password` for `hive` and `none` for `impala`. |
| `user` | The user the session runs as; empty is `anonymous`. |
| `password` | The password; empty sends the word `anonymous`, since a Hive that checks no password still refuses an empty one. |
| `database` | The database of names a statement does not qualify; default `default`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

Kerberos, ZooKeeper discovery and JDBC addresses are not supported.
Impala's port `21050` is its binary port, so HTTP on it is refused before a socket is opened; its HTTP port is usually `28000`.
A Hive set to `NOSASL` takes no login over TCP and still wants one over HTTP.
The password is sent without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`; any other plaintext connection that has a password is refused.
In every `verify-` SSL mode the certificate is checked against the host it is for, through an SSH tunnel too; the mode `require` checks nothing and shows a caution.
A connection that fails over TLS is not tried again without it.

## What it supports

- The editor: any statement, one at a time, as it is written.
  A semicolon at its end is left out, since Hive refuses it.
  Impala takes `OFFSET` only after an `ORDER BY`, so Studio writes no page past the first one there; a statement can hold its own `LIMIT` and `OFFSET`.
- The tree: databases with their tables, views, materialized views (Hive) and the functions somebody made in them, and the columns of each table.
  A partition's columns come last, as in the rows.
- The source of a table or a view, and of a function on Impala, is the statement the server writes with `SHOW CREATE`.
- Cancel, and the plan of a query with a plain `EXPLAIN`.
  Studio's analyzed plan is the same one, because Hive's `EXPLAIN ANALYZE` runs the statement.
- Health: the product, its version and the time of a round trip.

Agent mode and MCP are closed.
There is no monitoring panel and no maintenance, since the service gives no size, uptime or history.

## Sessions

Each run of the editor has a session of its own on the server.
`USE`, `SET` and temporary tables hold for that run and reach no other.
A session that only read is kept for the next run for at most a minute, because on Hive a new one can start an application.
When the server has ended a session, the next statement says so and is not sent a second time.

Studio ends its sessions when it closes the connection.
A session that was still opening when its statement or its connection was stopped is ended as soon as the server names it, for which Studio waits at most 30 seconds.
If the Studio process dies, Hive and Kyuubi end the session with the socket; Impala keeps it, and a statement in it runs on, until Impala's own idle limits end it.

Studio asks Hive for two settings per session: `hive.server2.async.exec.async.compile`, so that a long compile can be cancelled, and `hive.resultset.use.unique.column.names=false`, so that a column is `id` and not `orders.id`.
A Hive that lets no user change one of them, as with SQL standard authorization, is opened without that one.

## Cancel

A cancelled statement is answered at once, and is cancelled on the server behind it, over a second connection where the first is busy.
On a Hive set to `hive.fetch.task.caching=false` a simple query runs while its rows are fetched, and there the server went on with the work after a cancel.
Kyuubi ends a cancelled statement at once, but Spark can go on with the tasks of a large join, and later statements then wait for them.

## Read-only

None of these servers has a read-only setting for one session, so on a read-only connection the package reads each statement itself and sends only what it can tell is a read.
A read starts with `SELECT`, `WITH`, `FROM`, `VALUES`, `SHOW`, `DESCRIBE`, `EXPLAIN` of a query, or `USE`.
Refused before anything is sent:

- the words `INSERT`, `INTO`, `UPSERT`, `UPDATE`, `DELETE`, `MERGE`, `OVERWRITE` and `DIRECTORY` anywhere, since a write can follow a `WITH` or a `FROM`; a column of such a name can be written in backticks;
- `SET` and every other command, a program after `USING`, and a second statement;
- a call of `reflect`, `reflect2`, `java_method`, `try_reflect`, `matchpath`, `get_sql_schema`, `in_file`, `get_splits`, `get_llap_splits`, `ai_generate_text`, `ai_generate_text_default`, `xpath`, `xpath_boolean`, `xpath_double`, `xpath_float`, `xpath_int`, `xpath_long`, `xpath_number`, `xpath_short` or `xpath_string`, and Spark's `IDENTIFIER(...)`, which can name any of them in a string;
- a text the servers could read in different ways, such as `${...}`, an address without quotes, a `--` with no space before it behind a word, a number or an operator, a comment inside a comment, or a quote or a comment that does not end.

These are the servers' own functions that run code, compile a text, read a file of the server, start other work or call another service, out of all that Hive 4.2.1, Spark 3.5.9 and Impala 4.5.3 list.
A function that an administrator installed can do anything, and nothing in a statement shows it.
Where that matters, connect with a user the server itself gives no right to write.
On Kyuubi a read-only connection reads any file the server's user may read, since Spark reads data by its path in a `SELECT`, so rights on files belong on the server.

On a connection that is not read-only every statement goes to the server, and the server's own settings decide: Hive runs commands such as `dfs` and `add file` through this service.
`EXPLAIN REOPTIMIZATION` runs the statement on Hive, and Studio does not ask before it; read-only mode refuses it.
The question before a write is a help and no protection; read-only mode is.

## What the values mean

- A whole number past 2^53 - 1 and every `DECIMAL` is text with all its digits; `NaN` and the infinities are their names.
- `BINARY` is `\x` and hexadecimal digits.
- `TIMESTAMP` and `DATE` are the server's text.
- `ARRAY`, `MAP` and `STRUCT` are the text the server wrote, which is not always JSON.
- Two columns of one name are told apart by a number after the second.
- After a write, the number of rows is shown where the server says it: Hive and Impala do, Kyuubi answers none.
- The tree marks no key, since these servers do not check one.

## Limits

| What | Limit | Constant |
|---|---|---|
| Bytes of one message of the server | `33554432` | `MESSAGE_MAX_BYTES` |
| Bytes of all answers of one read of the tree | `67108864` | `MAX_CATALOG_BYTES` |
| Bytes of one statement | `1048576` | `STATEMENT_MAX_BYTES` |
| Columns of a result | `4096` | `MAX_COLUMNS` |
| Rows of one fetch | `10000` | `MAX_FETCH_ROWS` |
| Names in one list of the tree | `50000` | `MAX_LISTED` |
| Tables described at once | `2000` | `MAX_DESCRIBED` |
| Sessions that run statements at once | `4` | `MAX_STATEMENT_SESSIONS` |
| Milliseconds a statement waits for one | `10000` | `SESSION_WAIT_MS` |
| Milliseconds an unchanged session is kept | `60000` | `IDLE_SESSION_MS` |
| Milliseconds for each step of a login | `8000` | `LOGIN_TIMEOUT_MS` |
| Characters of the server's words in an error | `4000` | `SERVER_TEXT_MAX_CHARACTERS` |
| Characters of a server's text that is quoted at all | `1048576` | `SERVER_TEXT_READ_CHARACTERS` |
| Milliseconds a session may still take to open after a stop | `30000` | `LATE_SESSION_MS` |

The first fetch asks for 10 rows, and each next one for as many as fit in about 1 MiB by the size of the last.
One row larger than 32 MiB cannot be read.
Hive refuses the columns of a whole database for one table the user may not read; the package then asks table by table and leaves out the refused ones, with a note of how many.

## Measured against live servers

`bun run live:hive -- --product hive`, `impala` or `kyuubi` starts the product in containers of its own, fills it, and checks the built bundle under Bun and under Node.js.
Without `--product` it does so for each in turn.
Its `--capture` option writes the replies the tests replay (`tests/fixtures/README.md`).
Not measured: Hive 2 and 3, Impala 3, hosted services such as EMR, Dataproc and CDP, a server that takes Kerberos alone, Impala and Kyuubi with authorization, and values of `ARRAY`, `MAP` and `STRUCT` on Impala.
