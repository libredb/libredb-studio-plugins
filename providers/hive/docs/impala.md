# Apache Impala

The `impala` engine connects LibreDB Studio to Apache Impala through its HiveServer2 Thrift service, over TCP or HTTP.
`@libredb/provider-hive` serves it beside the `hive` engine, for Apache Hive and Apache Kyuubi, whose document is `docs/hive.md`.
It was measured on Apache Impala 4.5.3.
A server that is not Impala is refused at open, with the type to choose, and a release older than Impala 4 shows a caution.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The host of the Impala daemon, or of what stands in front of it. |
| `port` | Default `21050`, the binary port of HiveServer2's protocol; port `21000` is another protocol. |
| `thriftTransport` | `binary`, the default, or `http`, for Thrift over HTTP, usually on port `28000`. |
| `apiPath` | The path of the HTTP endpoint without its first slash; default `cliservice`. It is refused with `binary`. |
| `thriftAuth` | `none`, the default, for a server without LDAP; `password` for one with LDAP login. |
| `user` | The user the session runs as; empty is `anonymous`. |
| `password` | The password for `thriftAuth` `password`; empty sends the word `anonymous`. With `none` a password is refused, since the server would never check it. |
| `database` | The database of names a statement does not qualify; default `default`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

HTTP on port `21050` is refused before a socket is opened, since that is Impala's binary port.
Over HTTP the user may not contain a `:`.

## Signing in

With `password` the binary transport logs in with SASL PLAIN and the HTTP transport with HTTP Basic.
Impala closes a binary connection for a wrong user or password without a word, so the message then names the other causes too: a server that takes no login, or one that expects TLS.
A server that expects the other kind of login is told apart after at most 8 seconds over the binary transport.
Kerberos and JDBC addresses are not supported.

The password is sent without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`; any other plaintext connection that has a password is refused.
In every `verify-` SSL mode the certificate is checked against the host it is for, through an SSH tunnel too; the mode `require` checks nothing and shows a caution.
A connection that fails over TLS is not tried again without it.
TLS against a port that has none ends after 8 seconds over the binary transport, and only with the time of the call over HTTP.

## What it supports

- The editor: any statement, one at a time, as it is written, without the semicolon at its end.
  A text that starts with `:`, one of Impala's administration commands such as `:shutdown()`, is never sent.
- Paging: Impala takes `OFFSET` only after an `ORDER BY`, so Studio writes a `LIMIT` for the first page and offers none after it.
  A statement can hold its own `LIMIT` and `OFFSET`.
- The tree: databases with their tables, views and the functions somebody made in them, and the columns of each table.
  A materialized view is listed as a view, a function by its signature, since functions can share a name, and `_impala_builtins` is left out.
  A partition's columns come last, as in the rows.
- The source of a table, a view or a function is the statement Impala writes with `SHOW CREATE`.
- The plan of a query with a plain `EXPLAIN`, as the rows Impala answers.
  Studio's analyzed plan is the same one, so no plan runs the statement.
- Health: the product, its version and the time of a round trip.

Agent mode and MCP are closed.
There is no monitoring panel and no maintenance; `COMPUTE STATS` and `INVALIDATE METADATA` run in the editor.
Studio's schema comparison writes no DDL for a table, since it does not record the table's file format, partitions and location.

## Sessions and cancel

Each run of the editor has a session of its own on the server.
`USE` and `SET` hold for that run and reach no other.
A session that only read is kept for the next run for at most a minute.
When the server has ended a session, the next statement says so and is not sent a second time.

Studio ends its sessions when it closes the connection.
Impala keeps a session whose socket closed, so Studio ends each by name, over both transports.
One that was still opening when its statement or its connection was stopped is ended as soon as the server names it, for which Studio waits at most 30 seconds.
If the Studio process dies, the session stays and a statement in it runs on, until Impala ends it, by default 15 minutes after its connection was lost (`--disconnected_session_timeout`).

A cancelled statement is answered at once, and is cancelled on the server behind it, over a second connection where the first is busy.

## Read-only

Impala has no read-only setting for one session, so on a read-only connection the package reads each statement itself and sends only what it can tell is a read.
A read starts with `SELECT`, `WITH`, `FROM`, `VALUES`, `SHOW`, `DESCRIBE`, `EXPLAIN` of a query, or `USE`.
Refused before anything is sent:

- the words `INSERT`, `INTO`, `UPSERT`, `UPDATE`, `DELETE`, `MERGE`, `OVERWRITE` and `DIRECTORY` anywhere; a column of such a name can be written in backticks;
- `SET`, `COMPUTE STATS`, `REFRESH`, `INVALIDATE METADATA` and every other statement, and a second statement;
- a call of `ai_generate_text` or `ai_generate_text_default`, which send a text to another service, and of the functions of Hive and Spark that `docs/hive.md` lists;
- a text the products could read in different ways, such as `${...}`, a `--` with no space before it behind a word, a number or an operator, a comment inside a comment, a quote or a comment in a hint, or a quote or a comment that does not end.

A function that an administrator installed can do anything, and nothing in a statement shows it.
Where that matters, connect with a user the server itself gives no right to write.

On a connection that is not read-only Studio asks before `DROP`, `DELETE`, `UPDATE` and the like, as on every engine.
Here it also asks before a statement that overwrites, `INSERT /*+ SHUFFLE */ OVERWRITE` and `INSERT [SHUFFLE] OVERWRITE` included, and before `LOAD DATA`, `KILL`, `COPY` and `INVALIDATE`.
The question before a write is a help and no protection; read-only mode is.

## What the values mean

- A `BIGINT` past 2^53 - 1 and every `DECIMAL` is text with all its digits; `NaN` and the infinities are their names.
- A `FLOAT` is the shortest number of the same value, since Impala writes 1.1 as 1.100000023841858.
- `BINARY` is `\x` and hexadecimal digits.
- `TIMESTAMP` and `DATE` are the server's text.
- Two columns of one name are told apart by a number after the second.
- After a write, the number of rows Impala counts is shown.
- The tree marks no key, the primary key of a Kudu table included.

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

One row larger than 32 MiB cannot be read.

## Measured against a live server

`bun run live:hive -- --product impala` starts Impala 4.5.3 in containers of its own, once without a login and once with LDAP and TLS, and checks the built bundle over both transports under Bun and under Node.js.
Not measured: Impala 3, hosted services such as CDP, a server that takes Kerberos alone, Impala with authorization, and values of `ARRAY`, `MAP` and `STRUCT`.
