# Amazon Redshift

This package has not been run against Amazon Redshift yet.
What this document says of the server is what AWS's documents say; what it says of the package is held by tests against a server of the tests' own, and the wire protocol was also tried on PostgreSQL 17.6, which is not Redshift.
Amazon Redshift is a trademark of Amazon.com, Inc. or its affiliates; this package is not made or endorsed by Amazon.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The endpoint of the cluster or the workgroup, its name alone. AWS's console shows it with the port and the database behind it, which go into their own fields. |
| `port` | The port, default `5439`. |
| `user` | A database user. |
| `password` | The user's password. |
| `database` | The database to connect to. The tree shows the other databases too. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

The sign-in is a database user and a password.
Temporary credentials of `GetClusterCredentials`, `GetClusterCredentialsWithIAM` and the serverless `GetCredentials` are a user and a password too; the user goes in as it is given, with `IAM:` or `IAMR:` in front.
They expire, and then the connection needs new ones.
The package calls no AWS API, so it asks for no IAM keys, no profile and no identity provider.

Without TLS the password, or a hash that is as good as the password, crosses the network, so such a connection is made only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The modes `verify-system`, `verify-ca` and `verify-full` check the certificate and the name it is for, through an SSH tunnel too; `require` encrypts and checks nothing, and shows a caution.
A connection that fails over TLS is not tried again without it.

A server that refused the credentials once is not asked again by that connection: a changed password needs a new test or a new connection.

## What it supports

- The editor: one statement at a time, paged results, cancel, and the plan of a statement by `EXPLAIN`, which does not run it.
- The tree: databases, schemas, and in a schema its tables, external tables, views, late binding views, materialized views, functions and procedures.
- The columns and foreign keys of a table, and the server's own statement of a table, a view and a procedure.
  Redshift has no command that shows a function's statement.
- Health, and the panels Overview, Slow queries, Active sessions and Tables.

`COPY` from a file of this machine, parameters, the transaction buttons, inline edits, maintenance and ending a session are not supported.
`BEGIN`, `COMMIT` and `ROLLBACK` are statements like any other, and hold for the run they are in.
Agent mode and MCP are closed.

## What costs money

Redshift Serverless bills the time it computes, 60 seconds at the least for each time it starts, and counts every query, a health check's too.
So each of these can start that time:

- a statement of the editor, a cancelled one too: AWS bills the time it ran;
- an opened branch of the tree, a source, and the first look at the tree, which also asks for the name of the database;
- a panel when it is opened, and each time again where the page's refresh is turned on, which it is not by default;
- a cancel the protocol's own request did not achieve: `CANCEL` is sent then, and `pg_terminate_backend` where that did nothing.

A connection that is opened or tested signs in and sends no query.
Health sends none either: it is one empty round trip of the protocol.
Whether AWS bills a sign-in or an empty round trip is not known.
The package does nothing by itself: no timer of it sends a query.
Studio leaves out its background check of a connection to Redshift Serverless, which it knows by the host's name alone.
With a custom domain name or an address as the host, that check is sent: health, as above.
A page of a result asks the server for that page's rows alone, and a result that is not read to its end is stopped on the server.

## Sessions

Each run of the editor has a connection of its own, so `SET`, temporary tables and an open transaction hold for that run and reach no other.
Such a connection is lost where the server ends it, and Studio ends it after a row over 32 MiB and after a request to stop a statement that the server did not answer in time, since a late one would stop the next statement.
Then the next statement of the run is refused once, before anything is sent, and says so; the one after it opens a new connection.
A run whose connection was as new gets another one without a word.
A statement is never sent a second time.

A cancel asks the server to stop the statement and waits for the server's answer, so "cancelled" is said only of a statement that is over or was never sent.
Where the answer does not come in time, the connection is closed and the message says that the server did not confirm the stop.
A statement that still waits is taken out of its line, and nothing else is touched.
A statement that writes and has no more rows to send is left to end by itself.

A transaction that is open when its run ends is rolled back.

## Read-only

On a read-only connection the package reads each statement and sends only what it can tell is a read: one that starts with `SELECT`, `WITH`, `SHOW` or `EXPLAIN` of one of the first two.
Refused before anything is sent:

- every other statement, and a second statement in the text;
- a word that writes or runs something, wherever it stands: `INTO`, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `CREATE`, `DROP`, `ALTER`, `GRANT`, `REVOKE`, `COPY`, `UNLOAD`, `CALL`, `EXECUTE`, `PREPARE`, `LOCK`, `VACUUM` and `SET`; a table or a column of that name passes in double quotes;
- a call of a function whose name is not one of Redshift's own reading functions, since a function somebody made can do anything;
- a name behind a bracket and a dot, as in `(a).f`, which can be a call of `f`;
- the name of a function that acts, behind any dot, as in `t.pg_cancel_backend`;
- a word such as `LIKE`, `JOIN` or `CUBE` with a bracket behind it where it can be the name of a function;
- a comment inside a comment, a backslash in front of a quote, and any sign no query has.

A few rarer forms of a read are refused too, such as `UNPIVOT INCLUDE NULLS (...)` and `GROUP BY a, CUBE(b)`; a connection without the read-only box runs them.

Some of AWS's functions are not among the reading ones.
`CHANGE_QUERY_PRIORITY`, `CHANGE_SESSION_PRIORITY`, `CHANGE_USER_PRIORITY`, `PG_CANCEL_BACKEND`, `PG_TERMINATE_BACKEND`, `REBOOT_CLUSTER` and `SET_CONFIG` act on the server or the session.
`EXPLAIN_MODEL` returns a report on a model, which is read outside the database.
Behind a dot the functions of PostgreSQL 8.0 that act and take one argument are refused too, such as `NEXTVAL` and `LO_UNLINK`.

Then the statement runs in a transaction the package opens with `BEGIN READ ONLY`.
AWS does not say what the server refuses in one, so the package does not count on it.
AWS says that before patch 204 a read of an external or a shared table fails in a read-only transaction.

What the package cannot see:

- a view or a masking policy that calls a function somebody made: AWS says that a policy can use one ([Dynamic data masking](https://docs.aws.amazon.com/redshift/latest/dg/t_ddm.html));
- a function somebody made that is called without brackets, as `t.f` or `a[1].f` for `f(t)` or `f(a[1])`;
- a function somebody made that has the name of a reading one: Redshift chooses a function by its name and the types of its arguments, so one with other types is called, and so is one in a schema that stands before `pg_catalog` in the user's search path.

Where that matters, connect with a database user that has no right to write.

## The tree

It is read with the server's `SHOW` commands, and a name goes to the server as a value.
A schema without objects can be empty, or the user can lack a right on it: the server does not tell the two apart.
Redshift does not enforce foreign keys, and a primary key is not marked in the tree.
Distribution style, sort key, stale statistics and skew are not in the tree; a superuser reads them with:

```sql
SELECT "schema", "table", diststyle, sortkey1, size, tbl_rows, unsorted, stats_off, skew_rows FROM svv_table_info ORDER BY size DESC
```

## The panels

Each panel is a query on the server's own views.
`SYS_QUERY_HISTORY` and `SYS_SESSION_HISTORY` show a user their own statements and sessions; a superuser, and a user with `SYSLOG ACCESS UNRESTRICTED`, sees everybody's.
`SVV_TABLE_INFO` is for superusers and for a user granted `SELECT` on it, and it lists no empty table.
Slow queries are the last 24 hours', and the percentage of a table is its unsorted part.

## What the values mean

- A whole number past 2^53 - 1 and every `DECIMAL` is text with all its digits.
- `SUPER` is the server's text of it, so its numbers keep their digits.
- Dates, times, intervals, `VARBYTE`, `GEOMETRY`, `GEOGRAPHY` and `HLLSKETCH` are the server's text.
- A column of a type this package does not know is shown as the server's text, with the type's number as its name.

## Limits

| What | Limit | Constant |
|---|---|---|
| Bytes of one message that is not a row | `1048576` | `MESSAGE_MAX_BYTES` |
| Bytes of one row | `33554432` | `ROW_MAX_BYTES` |
| Columns of a result | `1664` | `MAX_COLUMNS` |
| Bytes of all answers of one read of the tree or a panel | `67108864` | `CALL_MAX_BYTES` |
| Bytes of one statement | `16777216` | `STATEMENT_MAX_BYTES` |
| Databases, or schemas of one database | `5000` | `MAX_CONTAINERS` |
| Objects of one schema | `50000` | `MAX_LISTED` |
| Objects described at once | `2000` | `MAX_DESCRIBED` |
| Columns of all of them | `100000` | `MAX_DESCRIBED_COLUMNS` |
| Objects described one after another, where `SVV_ALL_COLUMNS` has none of them | `100` | `MAX_DESCRIBED_SINGLY` |
| Connections that run statements at once | `4` | `MAX_STATEMENT_SESSIONS` |
| Milliseconds a statement waits for one | `10000` | `SESSION_WAIT_MS` |
| Milliseconds an unused one is kept | `60000` | `IDLE_SESSION_MS` |
| Milliseconds the server has for its first answer | `20000` | `FIRST_ANSWER_MS` |
| Milliseconds a statement has to end after a cancel | `5000` | `SETTLE_MS` |
| Characters of the server's words in an error | `4000` | `SERVER_TEXT_MAX_CHARACTERS` |
| Bytes of a server's text that is quoted at all | `65536` | `SERVER_TEXT_READ_BYTES` |

AWS's own limit for a statement is 16 MB.
AWS's `SHOW` commands end with an error past 133,500 objects, and past 10,000 before patch 204.
A row over the limit ends the connection of its run, and with it the run's settings, temporary tables and open transaction.

## How to try it

`tests/live/redshift-live.ts` runs the built bundle under Bun and under Node.js against PostgreSQL in a container of its own, for the wire protocol alone.
Where `REDSHIFT_HOST`, `REDSHIFT_USER`, `REDSHIFT_PASSWORD` and `REDSHIFT_DATABASE` are set, it also runs against that Redshift: it makes a schema, drops it at the end, and prints what the server does at each point below.

Not known until then:

- what the server refuses in `BEGIN READ ONLY`, and whether `SHOW` runs in one;
- whether the server stops at the page's row limit, on Redshift Serverless too;
- whether a cancel over TLS reaches the statement, on Redshift Serverless too;
- whether an empty round trip is free on Redshift Serverless;
- how the server answers a user whose password is stored with SHA-256;
- how the server reads a backslash in a string;
- the text of `SUPER`, `VARBYTE`, `GEOMETRY`, `HLLSKETCH` and intervals;
- how `SHOW` reads a name with an upper-case letter that is sent as a value;
- which databases and external tables `SVV_ALL_COLUMNS` covers.
