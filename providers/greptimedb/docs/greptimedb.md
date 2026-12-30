# GreptimeDB

`@libredb/provider-greptimedb` runs SQL and TQL on GreptimeDB over its HTTP interface, port 4000, and shows its databases with their tables, views and flows.
The package has been run against GreptimeDB 1.3.0 and 1.3.3, as one server.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The HTTP port, default `4000`. The gRPC, MySQL and PostgreSQL ports 4001, 4002 and 4003 are not used. |
| `user`, `password` | A user of the server's user provider. Both empty only for a server that asks for none. |
| `database` | The database a name without one is looked up in, `public` if empty. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A server started without `--user-provider` asks nobody for a password, and Test Connection says so.
A database whose name holds a hyphen is written with its catalog in this field, `greptime-my-db`: the server takes what stands before the first hyphen for the catalog.
The HTTP port has no TLS of its own, so put a proxy with TLS in front of it, or use an SSH tunnel.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
An address has no path.

## What it supports

- The tree: databases, and in each its tables, views and flows, at most 10,000 of a kind, with the columns of tables and views.
  A flow stands in the database of the table it writes to.
- A source: the statement that makes the object and its state as JSON, and for a table its partitions and the regions that store it, 1,000 of each.
  The server writes the statement of a table and of a flow from what it stores, and keeps that of a view.
- Pages, the plan of a statement, and Cancel.
- Health, an overview, and the 1,000 largest tables with their rows and sizes.

The primary key and the time of a table name a row together, so both are shown as its key, unless a newer row with the same key is kept beside the older one (`append_mode`).
Active sessions are not offered, since the server lists only the newest of the statements that run over HTTP.
Slow queries are not offered: the server keeps them in `greptime_private.slow_queries`, which can be read in the editor once a statement took long enough.
Agent mode and MCP are closed: whether the server refuses a write depends on the user of the connection.

## Statements

The editor sends one statement at a time, as it was typed.
A text that holds a second statement behind a `;` is refused before it is sent.
Everything behind `TQL` belongs to its statement, a `;` included, as the server reads it.

- `USE` and `SET` hold for their own request alone, and the result says so: in place of a `USE`, name the database in front of the table.
- There is no `UPDATE`: an `INSERT` with the same primary key and time replaces the row.
  The package refuses an `UPDATE` with this sentence, also one written by editing a cell.
- There are no transactions, so a change cannot be undone.
- `ADMIN`, `COPY`, `KILL`, `REPLACE`, `CREATE OR REPLACE` and each function that acts on tables or regions ask for confirmation in Studio, beside the statements it always asks for.
- Rows older than the `ttl` of a table disappear when the server merges its files, and rows of a table with `ttl = 'instant'` right after they were written.
- A sign that cannot be seen, such as a non-breaking space, is refused outside of quotes and comments, with its line.
- A binary value `X'...'` with anything but hexadecimal digits is refused, and so is a `#` or an `@` that is part of no name, except for the operator `@@` with a space behind it, as in `message @@ 'timeout'`.
- The server finds the PromQL of a TQL query, a TQL query inside `WITH a AS (TQL EVAL ...)` and the query of a `CREATE FLOW` by line and column, and counts a line end of Windows (CR LF) and a letter outside of ASCII in another way there.
  Where more than white space would be cut off or added, the package sends a space and a line feed for each line end of Windows outside of quotes, so a flow is also kept with these.
  Where a letter outside of ASCII or a line end inside of quotes still moves the place, it refuses the text.
  Begin a new line behind the letter or write it as `\u00e9`, keep what stands in quotes in one line, and leave out the `;` of a flow.
- A plan is asked for with `EXPLAIN`, for `TQL EVAL` with `TQL EXPLAIN`.
  `SHOW` and `DESC` have none.

Differences to other SQL databases, measured on 1.3.0 and 1.3.3:

- A cast of a number with a fraction to a whole type cuts the fraction off, and `round` rounds a half away from zero.
- `FETCH FIRST n ROWS ONLY`, `ROLLUP`, `CUBE`, `GROUPING SETS` and `LATERAL` are refused, and some subqueries that name a column of the outer query are.
- An empty text is a value and not null, and nulls are sorted last, or first where the order is descending, unless the statement says otherwise.
- Two columns of one `SELECT` may not have the same alias.
- A condition with an `IN` or a `NOT IN` that meets a null can answer other rows where it stands inside of an `OR`, a `NOT`, an `IS NULL` or an `IS NOT TRUE`: write the null out, as in `n IS NOT NULL AND n NOT IN (...)`.
- An `ORDER BY` a `CASE` with a `LIMIT` can answer other rows than the first of the whole result, and one by a calculation can be refused with a `LIMIT` and answered without: order by a column of the result there.
  Studio writes a `LIMIT` behind each `SELECT` it asks a page of, so this also holds for a statement that was typed without one.
- `TABLESAMPLE` has no effect: every row of the table is read.

### Pages

Studio writes `LIMIT` and `OFFSET` behind a `SELECT`, a range query with `ALIGN` and `FILL` included.
Studio asks for the answer of a `SHOW`, `DESC`, `TQL` or `VALUES` whole, up to the size one page may have, so give a `TQL` over a long time a wide step.
Each page runs the statement again, so without an `ORDER BY` two pages may repeat rows or leave some out.
The server builds an answer whole before it sends the first row, so a `LIMIT` in the text of a large read saves its memory and your time.

### Cancel and time

Cancel closes the connection of a read, and its rows end there.
One whose rows have not begun may go on on the server for some time, and the message says so.
How long depends on the statement and on when it is stopped: it goes on to the next place where the server looks for the end of its connection.
Where it was measured, a sum over one long series and a TQL range query ended within about a second, and a join of large tables went on for more than a minute.
So try such a join on a part of the rows first.
The server's own time limit, `http.timeout`, ends a statement in the same way: such a join ended later than the limit.
The server does not confirm the end of a write, so Cancel closes its connection too and does not say that it was cancelled.
An `INSERT` or a `DELETE` ends there and keeps the rows it changed by then, and a `CREATE`, an `ALTER` or a `DROP` is carried out.
Look at the data before you run it again.
A write whose answer was lost says that it may have been carried out; no statement is sent a second time.
The time of a statement is what Studio waits for, or the connection's statement timeout where that is shorter, and it ends a statement in the same way.

### Errors

An error points to its place in the text where the server names one, which it does for some of the texts it cannot read.
An error of more than about 16,000 bytes cannot be read, as one that repeats a long name or value: the package says that it was too long.
"The server failed and gives no reason" is mostly the answer to a result with an `INTERVAL` of days or months: cast it to `STRING`.

## What the values mean

- A whole number keeps every digit: one that a JavaScript number cannot hold is shown as its digits, inside of a document too.
- `DECIMAL` is shown as the server writes it, with all digits of its scale.
- A `FLOAT` is written by the server as a `DOUBLE`, so 0.1 shows as 0.10000000149011612.
- `NaN` and the infinities arrive as null.
- A timestamp is shown in UTC with 0, 3, 6 or 9 digits, by its type.
  A year before 0 or after 9999 shows as the whole number the server sent.
- An `INTERVAL` of hours and less is shown as `-01:00:00`, a duration as `1500 ms`.
- Times inside of a list or a structure stay whole numbers.
- A binary value is shown as `0x` and its bytes, the first 524,288 of them.
- A vector is shown as its bytes in the same way: read it with `vec_to_string(column)`.
- Where the documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns.
  A document of more than 253 levels is shown as its text in the same way.
- The rows in the Tables panel are those that are stored: older versions of a row, and rows that were deleted, count until the server merges them.

## Read-only connections

With Read-only on, the package reads a statement itself and sends it only where it knows it as a read.
A statement begins with `SELECT`, `WITH`, `VALUES`, `SHOW`, `DESC`, `DESCRIBE`, `EXPLAIN` or `TQL`, and holds none of the words of a write outside of quotes.
Each name in front of a bracket has to be a function the package knows as one that reads: it knows those of 1.3.0 and 1.3.3, so a function of a newer server is refused.
Functions that act, such as `flush_table` and `compact_table`, are refused in every place, and so are `ai_match`, `ai_choose` and `ai_score`, which send values to a service outside.
In PromQL, in a `TQL` statement and inside `WITH a AS (TQL EVAL ...)`, the functions that act are refused and any other name is left to the server, which knows PromQL's own functions alone there.
Outside of PromQL a number has to be parted from the word behind it by a space.

A user of the mode `ro` makes the server refuse writes itself: `reader:ro=...` in the file or the list of `--user-provider`.
Use both where nothing may be changed.
Test Connection says where a read-only connection has a user who may write; it finds out with `SET time_zone = 'UTC'`, which changes nothing beyond its own request.

## Limits

- The text of a statement may hold 1 MiB.
- A row may hold 16 MiB, a result 10,000 columns, and an answer 2,000,000 values at once, without those of documents that are shown as text.
- An answer to the tree, a source or a panel may hold 16 MiB, and those to one call 32 MiB together.
- The tree lists 5,000 databases.
- Columns are read for the first 200 objects of a kind at once, or for those whose answers stay within these 32 MiB, and at most 100,000 columns together.
  A view whose table is gone is left out there, and tells the server's words where it is opened by itself.
- A text of the server that is longer than 64 KiB is not quoted in a message, and one longer than 2,000 characters is cut.
- A request of the tree or a panel may take 30 seconds.
- 6 requests are open at once.

## Measured against live servers

`bun run live:greptimedb` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js: every type, each kind of statement and each function that acts on a read-only connection of a user who may do everything, a million rows, and each order in which a statement can be stopped, by what the server holds afterwards.
Its `--capture` option writes the answers the tests replay.
An older GreptimeDB connects and runs statements with a caution.
Not measured: a cluster of several nodes, and GreptimeCloud.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- A statement stands in the body of its request and never in the address, so the access log of a proxy does not keep it.
- No text of a statement is written to a log by the package.
