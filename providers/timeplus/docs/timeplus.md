# Timeplus Proton

`@libredb/provider-timeplus` runs SQL on Timeplus Proton over its HTTP interface and shows its streams and views.
The package has been run against Proton 3.0.19 and 3.0.33, the open source edition.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The HTTP port, default `8123`. `3218` works as well. The native port 8463 is not used. |
| `user`, `password` | The user of the server. Both empty comes in as the user `default`, where the server allows that. |
| `database` | The database of names without one in front. Empty for the user's own, usually `default`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A read without a setting of its own answers what is stored, whichever of the two ports it comes to.
Port 3218 knows some functions by one name alone: write `null_if` and `if_null`, which both ports take.
For TLS use port 3218 with a certificate in the server's configuration, or put a proxy with TLS in front of 8123.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
With the ready image, look at the users in the server's configuration and give `default` a password before the port is opened.
An address has no path.

## New rows

A stream keeps its rows, and a read of it answers those and ends.
To wait for new rows, write it into the statement:

```sql
SELECT * FROM devices SETTINGS query_mode='streaming'
```

Such a read never ends by itself, so the package ends it ten seconds after its start, or sooner where the connection's statement timeout is shorter.
What came until then is the answer, and a notice says how many rows that were.
It ends earlier where the page is full.
A count in this mode counts the rows that come after its start, not the ones that are stored.

A view can hold the same setting in its own text, and then every read of it waits, also one through another view.
The tree says "waits for new rows" beside such a view, and a click on it shows what comes in ten seconds.
A view that groups a time window may end by itself all the same.
The package asks the server about a read that has not ended after a quarter of a second; a read that is only slow goes on for as long as the statement may take.
The question is about the plan of the statement, for which the server runs a subquery that answers one value once more, for at most two and a half seconds.
A read that waits inside a join or a subquery, where the server does not tell it from a slow one, ends at the statement's time with a sentence that says what to look for.
A user that may change no setting gets no read of new rows from the server.

`EMIT` shapes the answers of a read of new rows and is ignored on one of stored rows, and the package says so.
An `INSERT` that would read new rows, and `SUBSCRIBE`, never end and are refused before they are sent: a materialized view does that work.

```sql
CREATE MATERIALIZED VIEW hot INTO alarms AS SELECT device, temperature FROM devices WHERE temperature > 40
```

## What it supports

- The tree: databases, and in each its streams, views, materialized views, external streams, dictionaries and the functions somebody made, at most 10,000 together, with their columns.
  A materialized view that has failed says so.
- A source: the statement the server writes for the object.
  Of an external stream only the settings that are known to hold no secret are shown, the others as `'[HIDDEN]'`, and so are a dictionary's password and a remote function's key.
  Of an address in any source the user and the password in front of the host are hidden, and each parameter whose name says that it is a secret, such as `key`, `token` or `pass`, and one named `code`.
  A source in which something is hidden is marked as partial.
- Pages, "Load more", the plan of a statement, and Cancel.
- Health, an overview, the first 1,000 streams with their rows and sizes, the statements that run now, the slowest ones since yesterday, and the disks.
  The server keeps its list of past statements only some time after its start, so the slowest ones may be empty until then.

Agent mode and MCP are closed in this version: a read-only session of an agent would stand on this package's own list of first words.

## Statements

The editor sends one statement at a time, as it was typed, of 1 MiB at most.
A text that holds a second statement behind a `;` is refused before it is sent.

- Leave `FORMAT` out: Studio reads only the format it asks for itself.
- `SET` and `USE` have no effect over HTTP, and the server refuses them.
  Write `SETTINGS` at the end of the statement, or the database in front of the name.
- An `INSERT` needs its list of columns, because the server adds `_tp_time` to every stream.
  It answers no number of rows, and its rows show about two seconds later.
- `UPDATE` is written as `ALTER STREAM ... UPDATE`.
- `CREATE OR REPLACE`, `DETACH`, `KILL`, `OPTIMIZE`, `RECOVER`, `RENAME`, `SYSTEM` and `UNSUBSCRIBE` ask for confirmation in Studio, beside the statements it always asks for.

### Pages

The statement is sent as it is and ended once the rows of the page came, so every form of a read pages, one with a `LIMIT` of its own included.
Each page runs the statement again and skips the rows before it, so rows written in between move the pages, and a statement without an `ORDER BY` may order its rows in another way.
A page is cut from the whole result, also behind a window function.
The rows before a page are read again to be skipped, so a page far behind in a large result takes longer.
Where the server does not confirm that the statement behind a full page has ended, a notice says so.
`SHOW` and `DESCRIBE` answer all their rows.
A row of `WITH TOTALS` is told in a notice.

### Cancel and time

Cancel ends a read on the server and says that it was cancelled only once the server has said so.
A statement that changes something, such as `CREATE` or `DROP`, is never said to have been cancelled once it was sent: the message says that it may have been carried out, so look at the data.
Where the server does not confirm the end within 10 seconds, the message says that the statement may still run.
The server cannot stop an `INSERT` and does not list one under Sessions: it goes on until it is done or its time ends, and what it stores stays.
The time of a statement is what Studio waits for, or the connection's statement timeout where that is shorter; the server is given it too, in whole seconds.
A statement that writes and whose answer was lost says that it may have been carried out; no statement is sent a second time.

## What the values mean

- An integer keeps every digit: one that a JavaScript number cannot hold is shown as its digits, also inside of a list, a map and a JSON value.
- A float is a number. One of 2^53 or more in an array or a map is a number too, and in a tuple or a JSON value it is shown as its digits.
- A decimal keeps its digits and the zeros at its end, and `nan` and the infinities are shown as words.
- A date and a time are shown as the server writes them, in the time zone of their column.
- Arrays, tuples and maps are shown with their items. A map that holds a key twice is shown as the server's own text.
- Bytes that are no UTF-8 do not arrive as they are: read them with `hex(column)`.

For a user that may change no setting a decimal loses the zeros at its end, and `nan` and the infinities show as null; Test Connection says so.

## Where Proton differs from other databases

These are the server's own answers, seen when 234 everyday statements were compared with those of SQLite.

| What Proton does | What to write |
|---|---|
| An outer join fills a missing side with `0` or an empty text. | `SETTINGS join_use_nulls = 1` for null. |
| Null stands last in `ORDER BY`, in both directions. | `NULLS FIRST` |
| `NOT IN` passes over a null in its list. | |
| `sum`, `min` and `max` over no rows are 0 or an empty text. A scalar subquery without a row is null. | |
| An alias hides a column of the same name in the whole statement, so `SELECT id + 1 AS id ... WHERE id = 2` compares the alias. | Another alias. |
| `CASE x WHEN 1 THEN 'a' END` without an `ELSE` answers null. | An `ELSE`, or `CASE WHEN x = 1 THEN 'a' END`. |
| `7 / 2` is 3.5, `round(2.5)` is 2, and `length` counts bytes. | `int_div`, `length_utf8` |
| `UNION` alone keeps rows that are there twice. | `UNION DISTINCT` |
| `GROUP BY 1` and `ORDER BY 2` take no number of a column. | The column. |
| A correlated subquery, `WITH RECURSIVE`, `<` in `JOIN ... ON` and `lag` over a whole result are refused. | |
| Names of streams, columns and most functions keep their case. | |

## Read-only connections

With Read-only on, the package runs `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXISTS` and `EXPLAIN`, decided by the first word of the statement, and refuses every other before it is sent.
It also refuses a statement that calls a table function that reaches a file, another server or a program, such as `file`, `url`, `remote` or `s3`.
In the place of a table it runs only the functions it knows, such as `table`, `tumble`, `hop`, `session`, `dedup`, `changelog` and `numbers`, and a view with parameters, whose arguments are all written `name = value`.
Behind `SETTINGS` it takes a number, `true`, `false` or `null` for any setting, and a text only for the ones it knows, such as `query_mode`, `seek_to`, the ones of a replay and `join_algorithm`.
Any other value there is refused, `default` too: leave the setting out for that.
A called name that is written with a backslash is refused, and so is a text with a thousand quotes, comments or `$` that never close.
It looks at the text of the statement alone: what a view calls in its own text runs when the view is read, and a dictionary reads its source.
A function that somebody installed on the server may run inside a `SELECT`.

Beside that each request asks the server for a read-only run.
For a user who may write, such a run takes no `query_mode`, so a read of new rows is refused, also one of a view that asks for them.
A statement that reads through one of the functions the package knows, and no view with parameters, is run as one of a user who may change settings and nothing else, and may ask for new rows.

This look at the statement and the read-only run are all that stands behind Read-only: it holds for what is sent through this package, and is no limit on what the user may do on the server by another way.
What the profile of the user says changes which reads there are: a user with `readonly: 2` may still ask for new rows, and one with `readonly: 1` may change no setting and gets none.

## Limits

- A row may hold 16 MiB, a result 10,000 columns, and an answer 2,000,000 values at once.
- A read of new rows is ended at 10,000 rows or 8 MiB.
- An answer to the tree, a source or a panel may hold 16 MiB, and those to one call 32 MiB together.
- Columns are read for the first 200 objects of a kind at once.
- A text of the server in a message is cut at 2,000 characters.
- 6 requests are open at once, and 2 more that end a statement or ask about one.

## Measured against live servers

`bun run live:timeplus` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js: 234 everyday statements with their second pages, a click on every object on both ports with and without new rows, five million rows, each order in which a statement can be stopped, and TLS.
Its `--capture` option writes the answers the tests replay.
Not measured: Timeplus Enterprise, a server of several nodes, and streams over Kafka, Pulsar and Iceberg.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- No text of a statement is written to a log by the package.
