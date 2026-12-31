# Dremio

`@libredb/provider-dremio` runs SQL on Dremio over the REST API of its console, port 9047, and shows its spaces and sources with what they hold.
The package has been run against Dremio 26.0.5, the community edition, on one node.
What this document says about Dremio Enterprise was read in [Dremio's documentation](https://docs.dremio.com/current/) and not tried.
Dremio Cloud is another API and is refused.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The coordinator, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The port of the console, default `9047`. The ports 31010 and 32010 are not used. |
| `authMethod` | How to sign in: `password`, a user of Dremio, or `token`, a personal access token. |
| `user` | A user of Dremio itself or of its LDAP; empty for a token. |
| `password` | The password, or the token. |
| `allowInsecureAuth` | Sends the password or the token without TLS to a host that is not this machine. |
| `database` | Context: where a name without its full path is looked up. |

An address has no path.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.

**Context** is a path of up to 16 names joined by dots, such as `Samples."samples.dremio.com"`.
A name with a dot, a quote, or a space at one of its ends stands in double quotes.
Where it is empty, a statement names its tables by their full paths.

**TLS**: enter in Host a name the certificate holds; an SSL mode that checks the name refuses another one.
Where the certificate holds the name of the TLS handshake and not the one in the request, Dremio refuses the request, so the package sends one name in both and there is no field for another server name.
Where it holds neither, 26.0.5 answered, so without the check such a name works too.
Through an SSH tunnel the package asks for the server by its own name, not by the tunnel's.

## Signing in

A user and a password make a login in Dremio, which the package ends when the connection is closed.
A login that Dremio no longer takes is made again once, without a word.
The first login of a user makes their home space in Dremio where it is missing.
Dremio refuses a password for a user of a single sign-on.

A personal access token is a feature of Dremio Enterprise and may be switched off there.
It is sent as it was typed and never ended.

What the user needs is `SELECT` on what they read, and the right of each write they run.
The community edition has administrators alone, so a user who may only select needs Dremio Enterprise.

## What it supports

- The tree: the spaces, the sources and the home of the user, and below each its folders, at most 16 deep, in one list.
  In each stand its tables, views, functions and files.
  What stands in a space or a source and in no folder of it is listed under `(not in a folder)`.
- The columns of a table or a view with their types.
  Dremio states no key and not whether a column can be null, so none is shown and each column reads as one that can.
- The source: the text of a view and of a function, and Dremio's description of a table as JSON, without its ids, its owner and who may see it.
- The editor: one statement at a time, of at most 1 MiB, four at once on a connection.
- Cancel, below.
- Health, and an overview with the version and the number of spaces and sources.

Agent mode and MCP are closed, and there is no plan button, no bound parameter, no transaction and no row edit.
`EXPLAIN PLAN FOR` runs in the editor.
The package sends nothing to anybody but the server of the connection.

### What the tree costs

No statement runs for the tree, the source, health, the overview or Test Connection.
The folders of a space or a source are asked for one by one, so opening one with many folders sends many requests.
The tree lists 1,000 spaces and sources, 2,000 folders of each with 500 requests, and 10,000 entries of a folder; beyond that it says so and the editor reads on.
The columns of the first 100 tables of a folder are read for completion.

- A folder or a file that Dremio has not made a table of is listed under Files, a folder with a `/` behind its name.
  Dremio may make a table of it by itself when a statement reads it, where the source is set so.
- A folder this user may not open stands in the tree without the folders in it.
  So does one that Dremio says it cannot read, and opening it says why.
- The home of the user is a space whose name begins with `@`.

## Statements

Each statement is a job in Dremio and stands in its list of jobs, a click on a table and each further page among them.
Dremio keeps the rows of a job for one day.

- **Each statement runs by itself.** `USE`, `SET` and `ALTER SESSION` have no effect on the next one, and the answer says so.
  Set Context on the connection, or write full paths.
  For a branch write `AT BRANCH` behind the table.
- **A text that holds a second statement** behind a `;` is refused before it is sent, since Dremio takes one and runs none of several.
- **A start that may have run is never sent again.** The API has no key that would make two starts one job.
  Only one whose login Dremio refused is sent once more, behind a new login.
  Where the answer to a start is lost, or is not one of Dremio, the message says that the statement may be running or done, and Jobs in Dremio shows which.
- **A text with letters outside of Latin-1**, such as `'ş'` or `'日本'`, was refused by 26.0.5 in a `SELECT` and an `INSERT`, and taken behind `WHERE name =` and in the `SET` of an `UPDATE`.
  Written as `_UTF8'ş'` it was the other way round.
- `COPY INTO`, `OPTIMIZE`, `VACUUM`, `ROLLBACK`, `ASSIGN`, `REFRESH`, `CREATE OR REPLACE`, `MERGE BRANCH`, `TRIGGER` and a call of `EXTERNAL_QUERY` or of an `AI_` function ask for confirmation in Studio, beside the statements it always asks for.

### Pages

Studio adds a `LIMIT` and an `OFFSET` to a query for each page, so each page is a job.
Without an `ORDER BY` a row may stand on two pages or on none.
Behind an `OFFSET` or a `FETCH` of your own nothing is added, since Dremio takes no `LIMIT` there.
"Load all" reads the whole result, 1,000,000 rows, 5,000,000 values and 256 MiB at most.

### Jobs

The editor answers the jobs of the last while with a statement:

```sql
SELECT job_id, status, query, submitted_ts FROM sys.jobs_recent ORDER BY submitted_ts DESC LIMIT 20
```

A text of a statement may hold values that its author would not show to everyone.

## Cancel

Cancel, a time that runs out and a closed connection stop the job by its id, and only a job this connection started.

| What happened | What the message says |
|---|---|
| Nothing was sent yet | The statement was cancelled before it was sent. |
| Dremio states the job as cancelled | Dremio stopped the statement. |
| It had ended before the stop arrived | It is shown, with the sentence that it had already ended and that what it wrote stays. |
| No end is stated within the wait | The stop is not confirmed, the statement may still run, and the id of its job. |
| The start itself got no answer | The statement may be running or done: look at Jobs. |

**A stopped write can have changed the table.**
A stop can arrive when the change is already made: on 26.0.5 that was seen for `UPDATE`, `DELETE`, `MERGE` and `OPTIMIZE`, and not for `INSERT` and `CREATE TABLE AS`.
So for anything but a read the message says to look at the table before the statement is run again.

The package asks after a job until it is over.
Where five questions in a row get no answer it stops the job, a long write too, and says that the connection was lost.

When Studio's own process ends, a job goes on to its end.

## Read-only connections

The package reads each statement and refuses what it cannot tell is a read, before it is sent.
Dremio's API has no switch for that.

- `SELECT`, `WITH`, `VALUES`, `SHOW`, `DESCRIBE` and `EXPLAIN` of a query pass; every other first word is refused.
- So is a word that only a write needs, such as `INSERT`, anywhere outside quotes; a column of such a name is written in double quotes.
- A function passes only where it is on the package's list, which holds the functions of Dremio's own reference but those that hand a text to a source, ask a model or list files.
  A function of your own is refused.
- An alias in front of a bracket is written with `AS`.
- So is a text that two readers of SQL take apart differently, such as a `/*` inside a comment, `/***/`, a hint, a backtick or a letter other than A to Z in the name of a function; the message says what to change.

What this does not do:

- A view can call a function its maker put into it, and only the view's name is in the statement.
- With Context set, a function that somebody stored there under the name of a built-in one can stand in for it.
  It can return what a function of a source answers, as a view can, and only its name is in the statement.
- A `SELECT` can make Dremio write by itself: it reads the state of a table again, or makes a table of a folder where the source is set so.

For a guarantee use a user of Dremio Enterprise who may only select.
Test Connection says the same.

## What the values mean

| Type | Cell |
|---|---|
| `INTEGER`, `BIGINT` | a number, or its text where a number would lose digits |
| `FLOAT`, `DOUBLE` | a number; `NaN` and the infinities as their text |
| `BOOLEAN` | true or false |
| `DECIMAL` | text, with every digit |
| `DATE`, `TIME`, `TIMESTAMP` | the text Dremio sent, with three digits behind the second and no zone |
| `VARBINARY` | the text Dremio sent, which is base64 |
| `LIST`, `STRUCT`, `MAP` | the JSON text Dremio sent |

A member of a `STRUCT` that is null is not in the text, since Dremio leaves it out.
A value that is missing is null, and an empty text is an empty text.
Two columns of one name come from Dremio with the second renamed, `a` and `a0`.
A column of `NULL` alone is an `INTEGER`.
`CREATE TABLE AS` answers one row for each file it wrote, and the count is the sum of their records.

The SQL INSERT export writes a `VARBINARY` with `UNHEX`; a row with a `LIST`, a `STRUCT` or a `MAP` is left out and named.
It writes each text as `'...'`, so 26.0.5 refuses the row where one holds letters outside of Latin-1.

## Limits

- One answer may hold 32 MiB, and all answers of one call of the tree 256 MiB.
- A result or a table may have 6,400 columns, the most Dremio allows.
- A name that an address does not keep, such as `..`, and a path over 8,000 bytes are not opened in the tree; the editor reads them.
  A letter outside of ASCII takes up to 12 bytes of it.
  A long token can make an address too long for Dremio before that; the folders of its space or source are then not listed, and the message says why.
  With a longer one the connection does not open, and the message names the token.
- An entry with a control character in its name, or with a name over 1,024 characters, is not listed.
  The count of its kind says how many were left out; a space, a source or a folder of such a name is left out without a word.
- A request may take 30 seconds, and the start of a statement the whole time the statement has.
- A read that Dremio could not answer for the moment, or whose connection was lost, is sent again up to three times.
  The login it needs is sent again with it; a start and a stop are not, but for the one request behind a new login.

## Checking it

`bun providers/dremio/tests/live/dremio-live.ts` checks the package under Bun and under Node.js on its own scripted server, which needs nothing and says nothing about Dremio.
With `DREMIO_LIVE_URL` and either `DREMIO_LIVE_USER` and `DREMIO_LIVE_PASSWORD` or `DREMIO_LIVE_TOKEN` set it then asks that server.
`DREMIO_LIVE_CA` names a file with the authority of its certificate.
It writes nothing there, unless `DREMIO_LIVE_WRITE_IN` names a folder: then it makes, fills and drops one table in it.
It prints a number, a result and a sentence for each check, and nothing of the server.

Not measured: an access token, a user of an LDAP or a single sign-on, a user without rights, any release but 26.0.5, versioned catalogs and branches, and a value of `VARIANT`.
Test Connection says where the version is another one.

## Usage data

Dremio Enterprise on Kubernetes sends usage measurements to its makers, which [its documentation](https://docs.dremio.com/current/admin/service-telemetry-kubernetes) describes and says must stay on.
That is between the server and its makers; the package takes no part in it.

## Security notes

- The password, the token and the login are kept out of every message, also where the server repeats them.
- They go to the configured server alone, and a redirect is not followed.
- The password stands in the request of the login and in no other.
- What the server says of a failed statement is shown without its stack trace.
