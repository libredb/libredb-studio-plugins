# InterSystems IRIS

`@libredb/provider-iris` runs SQL on InterSystems IRIS over the source code API of its web server, and shows its schemas, tables, views, routines and triggers.
The package has been run against InterSystems IRIS 2026.1 and 2026.3.
It needs no driver and no file of InterSystems.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The web server of IRIS, or a proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The port of the web server, default `52773`. The superserver port 1972 is not used. |
| `user`, `password` | An account of IRIS that may use the API. |
| `database` | The namespace, default `USER`. One connection shows one namespace. |
| `apiPath` | The path of the API, default `/api/atelier`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

The API must have version 6 or a later one, which IRIS has since 2023.1.
Caché has an older one and is refused.
A Locked Down installation switches the API off.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.

## The account

The package calls two routes and no other: the root of the API, and the one that runs a statement.
The API itself can do more: it reads, writes, compiles and deletes code on the server.
So the right to use it is more than the right to run SQL, and Test Connection says so each time.
Studio therefore asks for a second click on Establish Connection when a connection is saved.

- Use an account for Studio alone.
- On 2026.3 give it the resource `%Development_IDE`, and not `%Development`.
  Up to 2026.2 there is `%Development` alone.
- Give it read on the resource of the database, such as `%DB_USER:R`.
  Without it the namespace is not there for the account.
- For a connection that may change something, it needs write on that resource too.

Set what the account may do here with its right on the resource of the database.
With read and without write the server refuses `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `CREATE`, `ALTER` and `DROP`.
The tree shows what the server's catalog lists for the account.

Where nobody shall have a right of a developer, an administrator can publish a web application of their own, with the dispatch class `%Api.Atelier` and a resource of its own, and name its path in Path prefix.
It needs an access rule of the kind "percent class" for `%Api.Atelier` beside that, or every account gets HTTP 403.

Each request signs in by itself, and no cookie is kept, so a changed password holds at once.
The server keeps a session for each request until the timeout of the web application, an hour unless it was changed.
An application of your own with a short timeout keeps these few.

## What it supports

- The tree: the schemas of the namespace, without the server's own, with their tables, views, procedures, functions and triggers.
  A table has its columns, its indexes, its primary key and its foreign keys.
- A source: a view as a `CREATE VIEW` put together from the query the server keeps, and the body of a routine or a trigger.
- Pages, "Load more", the plan of a `SELECT`, an `UPDATE` or a `DELETE`, and Cancel.
  Each line of a plan is a row.
- Health, an overview with the number of tables and views, and the statements that run now.

A routine stands under Procedures or Functions as the server's catalog has it: one made with `CREATE PROCEDURE` may be a function there.
The procedure that every table brings, `<table>_Extent`, is left out.
The server keeps no statement that makes a table, and for a routine written in SQL it keeps the ObjectScript it made of it.
The namespace `%SYS` shows the server's own schemas.
Agent mode and MCP are closed: the server has no read-only boundary for one statement or one session of this API.

## Statements

The editor sends one statement at a time, as it was typed.
A `;` at its end is taken off, and a text with a second statement behind a `;` is refused before it is sent.

- `[` means "contains" in IRIS and has no closing bracket.
  Studio takes it for a pair, so it does not find the end of a statement with one: select the statement to run it where the editor holds more than one.
  It also asks before it runs one, since it cannot tell whether the text behind the bracket writes.
- Each request may meet another process of the server.
  So `START TRANSACTION`, `COMMIT`, `ROLLBACK`, `LOCK TABLE`, `SET OPTION`, `DECLARE` and the other statements that hold for a process are refused: they would not hold for the next statement.
  Every statement is committed by itself.
- `?` and `:name` are refused, since a run has no parameters; the server would read `:name` as null.
- `/*#` is refused, since the server reads some of these comments as instructions.
  A comment that begins with `/*/` is refused too, since it can be read in two ways: put a space behind its `/*`.
- A write answers no number of rows.
- A `CALL` may answer several results; the first is shown, and a notice says how many there were.
- `CALL`, `CREATE OR REPLACE`, `INSERT OR UPDATE`, `LOAD`, `TUNE`, `BUILD`, `PURGE`, `FREEZE`, `UNFREEZE`, `TRAIN`, `CANCEL`, `REVOKE` and `EXPLAIN STAT` ask for confirmation in Studio, beside the statements it always asks for.
- Do not use Format on a statement with `->`: it is written as `- >`.
- An error that a value caused, one its column does not take or one a unique column has already, names the column and leaves the value out.

### Dates

The server compares a date in its own form.
`WHERE d = '2026-01-31'` finds nothing in a column of the type `DATE`, and answers no error.
Write `WHERE d = {d '2026-01-31'}` or `WHERE d = CAST('2026-01-31' AS DATE)`, and `{ts '2026-01-31 10:20:30'}` for a time stamp.

### Pages

The page is asked for beside the statement, so every read pages and none is rewritten.
Each page runs the statement again and passes over the rows before it, so rows written in between move the pages, and a statement without an `ORDER BY` may order its rows in another way.
Only a statement that is known to read gets a second page.
A page ends at row 100,000 of the statement at the latest.

### Cancel and time

The server works a statement out also when nobody waits for it any more.
So the package writes a comment behind each `SELECT`, `INSERT`, `UPDATE`, `DELETE` and `CALL`, `/*#TAG studio-0123456789abcdef-1 */`, which the server keeps with the statement.
Cancel finds the statement by it and ends it with `CANCEL QUERY`.
The server then takes the changes of an `INSERT`, an `UPDATE` or a `DELETE` back, as a rule.
Where the end of the statement was as near as its stop they may stand, so look at the data before you run it again.
What a statement with `%NOJOURN` or a `CALL` had changed until it was ended may stay.
A connection has two such comments, so the server keeps at most two cached queries more for a statement from it.

- Another statement, such as a `CREATE`, has no such comment.
  Cancel stops waiting for it, and the message says that it may have been carried out.
- Where the server does not end a statement within 5 seconds, Studio stops waiting, and the message says that the server may still work on it.
- A statement ends in the same way at the connection's statement timeout, or after 5 minutes.
- The web server in front of IRIS has a time limit of its own, 60 seconds unless it was changed.
  The message then says whether the statement was still found running.
  An administrator can raise Server Response Timeout.
- A write whose answer was lost or cannot be read says that it may have been carried out; no statement is sent a second time to try again.

## What the values mean

The API writes a null number as `0` and a null `BIT` as `false`.
So a read whose answer holds a `0` or a `false` is asked for a second time with a `SELECT` of the package around it, which has the server write each value as a text, and only that second answer is shown.
The same is done for a stream, for a text that reads as JSON, and for a value the API cannot write, such as a vector, `NaN` or an infinity.
Between the two the data may change, as between two pages.
Where no `SELECT` fits around the statement, as for a `UNION` with an `ORDER BY`, a `CALL` or a function outside the closed list, the first answer is shown, and a notice names the columns in doubt.

- A `BIGINT` that a JavaScript number cannot hold is shown as its digits, and so is every `NUMERIC`.
- Dates and times are shown in the server's ODBC form, without a time zone and without the zeros at the end of a fraction.
- An empty text and null are told apart.
- `VARBINARY` is shown as bytes, and so is what `$LISTBUILD` answers.
- A column whose stored form differs from the one it is displayed in, such as an enumeration with display values or a `%List`, is shown as it is stored.
  Write `%ODBCOUT(X)` for the displayed form.
  A read that also holds a vector, `NaN` or an infinity shows the displayed form of each text.
- Of a stream the first 65,536 characters are read, and a notice says where there may be more.
- The export writes a `BIT` as `1` or `0` and leaves out a row with a binary value, since IRIS has no literal for one.

## Read-only connections

With Read-only on, a statement runs only where every part of it is known to read.

- It begins with `SELECT`, with a `WITH` that leads to one, or with `EXPLAIN` of one of these without `STAT`.
- It holds no `INTO`, `FOR UPDATE` or `FOR SHARE`, and no `$$`.
- Every name in front of a round bracket is a word of the grammar or a function of a closed list, which follows the SQL reference of 2026.3.
  A stored function may write, so each of them is refused, also with a schema in front or in double quotes.
  `EMBEDDING`, `PREDICT`, `PROBABILITY`, `SEARCH_INDEX` and `%OBJECT` are not on the list, and neither is a function a later release brings.
  `LATERAL`, `FILTER`, `XMLATTRIBUTES` and `%FIND` with a function are refused as well, and `JSON_TABLE` runs only with a text or a column in front of its path.
- These functions run only as `{fn NAME(...)}`, which is always the server's own: `ACOS`, `ASIN`, `ATAN`, `ATAN2`, `CONCAT`, `COS`, `COT`, `CURDATE`, `CURTIME`, `DATABASE`, `DAYNAME`, `DAYOFMONTH`, `DAYOFWEEK`, `DAYOFYEAR`, `EXP`, `LOG`, `LOG10`, `MONTHNAME`, `PI`, `QUARTER`, `SIN`, `TAN`, `TIMESTAMPADD`, `TIMESTAMPDIFF`, `TRUNCATE` and `WEEK`.
- Where a table may stand, behind `FROM`, `JOIN` or a comma, no call but `JSON_TABLE` runs, since a stored query may write.
- The list was checked on 2026.1 and 2026.3.
  Another release may lack one of these functions, and a stored one of its name would run there.
- A name with a letter outside ASCII stands in double quotes.

The package looks at the text of the statement alone.
A view, a computed column or a row-level rule runs the code its author wrote, and a foreign table reads from where it points.
So use an account that has read on the database and not write.

## Limits

- An answer may hold 32 MiB, 10,000 columns, 500,000 rows and 2,000,000 values, one to the tree, a source or a panel 8 MiB.
- The tree lists 10,000 schemas, and 10,000 objects of a kind in a schema; past that it refuses, so no list is cut without a word.
- Two requests are open at once, and one more that ends a statement.
  The smallest licence has 8 connections for everybody.
- The catalog keeps the first 8,192 characters of a routine and the first 4,096 of a trigger; a source cut there says so.
- A text of the server that is longer than 64 KiB is not quoted in a message, and one longer than 2,000 characters is cut.
- A request of the tree or a panel may take 30 seconds.

IRIS for Health and the releases before 2026.1 were not tried; Test Connection says where a release was not tested.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- No text of a statement is written to a log by the package.
