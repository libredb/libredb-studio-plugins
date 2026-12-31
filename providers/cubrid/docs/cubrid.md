# CUBRID

`@libredb/provider-cubrid` connects LibreDB Studio to CUBRID through a broker, in the broker's own protocol.
It was measured on CUBRID 11.4.7 and 11.2.9.
Another release opens with a caution, and one older than 11.2 is refused.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The address of a broker. |
| `port` | The broker's port, default `33000`, which is `broker1`; `query_editor` has `30000`. |
| `database` | The database's name in its exact letter case. At most 31 bytes, and without `@`: the server's address goes into `host`. |
| `user` | The user; its letter case does not matter. At most 31 bytes. |
| `password` | The user's password, empty for a user without one. At most 31 bytes. |
| `textEncoding` | How the database's text is stored: `utf-8`, `iso-8859-1` or `euc-kr`. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

The sign-in sends the password as it is.
A connection without TLS is therefore made only to this machine, through an SSH tunnel, or with `allowInsecureAuth`: anybody on the path could read the password and every row.

A broker takes either TLS connections or plain ones, never both: `SSL=ON` in `cubrid_broker.conf` makes it one for TLS.
The package says which of the two a broker takes when the SSL mode does not fit it, and never tries the other one by itself.
In every `verify-` SSL mode the certificate is checked against the host it is for; the mode `require` checks nothing and shows a caution.

`utf-8` fits a database made with a `.utf8` locale.
A database that says it stores `iso88591` or `euckr` opens with a caution while `textEncoding` is `utf-8`, since a letter outside ASCII would be read and written wrong.
A letter the chosen encoding does not have is refused before anything is sent.

A server configured with `no_backslash_escapes=no` or `ansi_quotes=no` is refused: the package reads statements with CUBRID's default settings only.

## What it supports

- The editor: any statement, one at a time. A text with a second statement is refused before it is sent.
- Transactions, which `CREATE`, `ALTER` and `DROP` are a part of.
- Cancel, and the plan of a query or of a statement that changes rows, without running it.
- The tree: the owners with their tables, views, procedures, functions, serials, synonyms and triggers, the columns, keys and indexes of a table, and the statement that makes each object.
- Health, and the panels Overview, Active sessions and Tables.

Agent mode and MCP are closed in this version: a read-only session of an agent would stand on this package's own reading of a statement.
There are no bound parameters, no maintenance and no import.

What a user is shown is what the server shows them.
Only a member of DBA sees the size of the database, the number of connections, the sessions, the rows and size of a table, and the body of a trigger.
Another user reads `N/A` there, or the reason, and never a zero.
Overview counts each partition of a table as a table, as the server's catalog does.
The rows and the size of a table are the server's estimates: they follow a change late, and long texts are kept outside of the size, so a table with 60 texts of 1 MB can be shown with 320 KB.
The hit ratio is the server's own number, and it can be a little over 100%.

The definition of a table is the server's own text, which names no owner.
That of a view, a serial, a synonym, a trigger and a Java routine is written by the package from the catalog.
A serial is written with `NOCACHE` and with its present value as the first one.
CUBRID 11.2 takes no owner before the name of a routine, so there the text has none.

## Sessions

Each run of the editor has a connection of its own, and so has a transaction.
`SET` and session variables hold for that run and reach no other.
CUBRID ends a connection that is idle when the broker is busy, and one whose process has grown behind a large answer.
A statement whose connection is lost before it was told to run did not run: Studio prepares it once more on a new connection where the run had only read on the lost one and has no result of it open, and otherwise refuses it once and says that it did not run.
A statement counts as a read where a read-only connection would send it and it holds no label such as `:v`.
So a run that has changed data, set something or called a routine of your own is told: settings, session variables and the number `LAST_INSERT_ID` answers end with the connection.
A view that calls a routine which inserts counts as a read, since the text of the query does not show it, so there `LAST_INSERT_ID` can answer `NULL` behind a lost connection.
A statement that was told to run is never sent a second time.

Outside a transaction each statement is committed by itself.
A statement that fails is rolled back by the server, which also ends the other results of its run that are still being read.

A cancel asks the broker once to interrupt the statement, on a second connection.
On the measured servers a query, an `INSERT` and a statement that waited for a lock ended within a few milliseconds, and the next statement on the same connection was whole.
A statement that does not stop within 10 seconds has its connection closed, and the message says that it may still run: on CUBRID a write goes on when its connection ends, and it may be kept.

A transaction the server ended to resolve a deadlock, or that a `COMMIT` typed among its statements ended, takes no more statements until the next begin.
A commit whose answer does not come says that it may or may not have taken effect.
A query with more rows than its first answer holds is committed behind that answer.
Where the server does not answer that commit within 10 seconds, the connection is closed, and the message says that the first rows were read and that the end of the transaction is not known.

## Read-only

CUBRID has no read-only transaction.
On a read-only connection three things stand in front of a write.

First, the package reads each statement to its end and sends only what it can tell is a query: one that starts with `SELECT`, `WITH`, `VALUES`, `VALUE`, `SHOW`, `DESC`, `DESCRIBE` or `EXPLAIN`.
Refused before anything is sent:

- every other statement, and a second one behind a semicolon;
- `UPDATE`, `DELETE`, `MERGE`, `INTO`, `TO`, `WITH INCREMENT` and `:=` inside a query;
- `NEXT_VALUE`, `INCR` and `DECR`, which change what they read;
- `BENCHMARK`, since Studio cannot tell what it runs;
- a function that is not on the package's list of the server's own functions, and one of those with another number of arguments than the server's own takes, since a function somebody made can have the same name;
- `DBLINK` and a table with `@` behind its name, which are on another server;
- `CLOB_FROM_FILE`, `BLOB_FROM_FILE`, `CHAR_TO_CLOB` and the other functions that read or make a file;
- a quote, a comment or a parenthesis that does not end, and any character that is not read here.

Then the server itself has to call the statement a query before it runs.
Last, what ran is rolled back once its rows are read.

A query can call a function somebody made without naming it, through a view.
What such a function changes is rolled back with the query, but a function that commits by itself is not taken back.
A view can also draw from a serial, which moves the serial for good: no rollback takes that back, and the text of the query does not show it.
Where that matters, connect with a user who has `SELECT` alone, on a broker with `ACCESS_MODE=RO`: that is the surest read-only connection, and the server keeps it.

## What the values mean

- A whole number past 2^53 - 1 and every `NUMERIC` is text with all its digits.
- `BIT`, `BIT VARYING` and `BLOB` are `\x` and hexadecimal digits.
- `DATE`, `TIME`, `TIMESTAMP` and `DATETIME` are text, with milliseconds for `DATETIME`; the types with a zone have it behind the time.
- `MONETARY` is its number: the protocol does not carry its currency.
- `SET`, `MULTISET` and `LIST` are lists of their values. CUBRID sends a collection whose elements are of more than one type as `NULL`, so it is shown as `NULL`. A row with more than 250,000 elements in its collections shows them as text.
- `CLOB` and `BLOB` are shown whole or refused with their column and size, never cut. CUBRID keeps one that is not stored in a table only until its statement ends: write `SELECT 'x'`, not `SELECT CHAR_TO_CLOB('x')`.
- An empty text put into a number column is stored as `0` by the server.
- Two columns of one name are told apart by a number behind the second.

## Editing rows

A row is edited by its primary key.
CUBRID compares a quoted number with a `NUMERIC` by its first nine decimals, so `'0.1000000001'` finds the row `0.1`.
A `NUMERIC` with more than nine decimals is therefore named `DECIMAL`, which is CUBRID's other word for it, and no row is edited by a key of that type; Studio gives the reason it has for dates.
Keys of `DATE`, `TIME`, `TIMESTAMP` and `DATETIME`, and of `FLOAT` with a fraction, are refused by Studio.
CUBRID itself refuses a quoted key of `BIT` and `NCHAR`, and then changes nothing.
Studio writes a `NUMERIC` key in quotes, and CUBRID takes such a key up to a length: CUBRID 11.4 up to 29 digits, and CUBRID 11.2 up to 6 digits in front of the point.
So on 11.2 a row with a `NUMERIC` key from 1,000,000 on cannot be edited in the grid.
The server refuses the edit and changes nothing; `UPDATE` with the number without quotes works there.

## Where CUBRID differs

These answers are the server's own, and other databases give another one:

- `1/3.0` is `0.333333333`: a division of exact numbers keeps nine decimals.
- `ROUND(1.005, 2)` is `1.010`, and `CAST(12.7 AS INTEGER)` is `13`.
- `1/0` and `CAST('abc' AS INTEGER)` are errors, not `NULL` or `0`.
- `'a' = 'a '` is true: blanks at the end do not count.
- `CASE WHEN NULL THEN` is refused, since a `NULL` alone is no condition there.
- A join has no `USING`, and `NATURAL JOIN` refuses a column both sides have when the query names it.
- A column without a name is called as the server writes its expression, such as `id mod 2`.
- `LIMIT` is not allowed behind a query without a table, behind `HAVING` without `GROUP BY`, and beside a condition on `ROWNUM`: Studio sends such a query as it is written, and so one that has `ROWNUM` in its list of columns alone, where CUBRID would take a `LIMIT`.
  Its result has one page, which holds every row: a query with `ROWNUM` over a large table brings the whole table, so write its own bound, such as `WHERE ROWNUM <= 100`.

## Limits

| What | Limit | Constant |
|---|---|---|
| Bytes of one answer of the server | `33554432` | `ANSWER_MAX_BYTES` |
| Bytes of an answer before the sign-in is done | `65536` | `SIGN_IN_MAX_BYTES` |
| Bytes of all answers of one read of the tree or a panel | `67108864` | `MAX_CATALOG_BYTES` |
| Values of all of them, each row counted as one more | `3000000` | `MAX_CATALOG_VALUES` |
| Bytes of one statement | `1048576` | `STATEMENT_MAX_BYTES` |
| Bytes of one large object | `16777216` | `LOB_MAX_BYTES` |
| Bytes of a plan, whose whole lines within them are shown | `1048576` | `PLAN_MAX_BYTES` |
| Owners of the tree | `10000` | `MAX_OWNERS` |
| Names in one list of the tree | `50000` | `MAX_LISTED` |
| Tables described at once | `2000` | `MAX_DESCRIBED` |
| Columns of all of them | `200000` | `MAX_DESCRIBED_COLUMNS` |
| Tables of the panel | `2000` | `MAX_TABLES` |
| Bytes of a database, a user and a password | `31` | `MAX_FIELD_BYTES` |
| Connections that run statements at once | `4` | `MAX_STATEMENT_SESSIONS` |
| Milliseconds a statement waits for one | `10000` | `SESSION_WAIT_MS` |
| Milliseconds for each step of an open | `8000` | `STEP_TIMEOUT_MS` |
| Milliseconds a cancelled statement has to stop | `10000` | `STOP_MS` |
| Milliseconds the server has to commit a query behind its first rows | `10000` | `COMMIT_TIMEOUT_MS` |
| Characters of the server's words in an error | `4000` | `SERVER_TEXT_MAX_CHARACTERS` |
| Bytes of a server's text that is quoted at all | `65536` | `SERVER_TEXT_READ_BYTES` |

A longer statement than 1 MiB takes the server long to read, so it is refused before it is sent.
Each open connection of Studio holds up to five processes of the broker, whose number is `MAX_NUM_APPL_SERVER`: one for the tree and four for statements.
A transaction, and a plan while it is read, take one of the four.

## Measured against a live server

`tests/live/cubrid-live.ts` starts CUBRID 11.4 and then 11.2 in a container of its own, fills it, and checks the built bundle under Bun and under Node.js.
It needs one CPU, 2 GB of memory and about three minutes, and no licence has to be accepted.
Its `--capture` option writes the answers and the refusals the tests replay.

Not measured: a broker on Windows, which hands a client on to another port; CUBRID 11.3 and releases before 11.2; a pair of servers for high availability; a sharded broker; and a database that stores `euckr`.
