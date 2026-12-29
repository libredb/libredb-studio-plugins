# Databricks

This package has not been run against Databricks yet.
What this document says about Databricks was read in its documentation on 2026-12-29, whose pages are named beside it; what the package does was tried on a server scripted from that documentation, which says nothing about Databricks itself.
`@libredb/provider-databricks` runs SQL on a Databricks SQL warehouse over the [SQL Statement Execution API](https://docs.databricks.com/aws/en/dev-tools/sql-execution-tutorial) and shows the catalogs of Unity Catalog.
SQL warehouses only: the clusters of a workspace are not reached.

## Connection fields

| Key | What it does |
|---|---|
| `host` | Server hostname, from the Connection details of the SQL warehouse. |
| `warehouse` | The id of the warehouse, or the HTTP path that ends in it. |
| `authMethod` | How to sign in: `token`, a personal access token, or `oauth`, a service principal. |
| `user` | The application ID of the service principal; empty for a token. |
| `password` | The personal access token, or the client secret of the service principal. |
| `database` | The catalog a name of fewer than three parts is looked up in; the workspace's default where it is empty. |
| `schema` | The schema a name without one is looked up in; it needs a catalog. |
| `workspaceId` | The number behind `?o=` in the browser, only for an address all workspaces of an account share. |

Paste URL takes the JDBC URL of the Connection details or a `databricks://` URL.
A workspace's `https://` address goes into Server hostname, without a path; the `?o=` behind it may stay.
A parameter of the URL the package does not apply is named, never with its value.

### Hosts

The token goes out with every request, so the package reaches Databricks' own hosts and no other, over HTTPS with the certificate checked, and no field lifts that:

- `*.cloud.databricks.com`, `*.cloud.databricks.us` and `*.cloud.databricks.mil`,
- `*.azuredatabricks.net`, `*.databricks.azure.us` and `*.databricks.azure.cn`,
- `*.gcp.databricks.com`,
- the [address of an account](https://docs.databricks.com/aws/en/admin/account-settings/custom-url), `<name>.databricks.com`, with a Workspace ID.

The account console, a proxy with a name of its own and an SSH tunnel are refused.
A redirect is not followed.
Credentials are the ones entered: no environment variable, profile or configuration file of Studio's server is read.

## Signing in

**A personal access token** ([page](https://docs.databricks.com/aws/en/dev-tools/auth/pat)): create it with the scope type "Other APIs" and the scopes `sql`, with full access, and `unity-catalog`, with Read.
Where a workspace narrows tokens by itself, one that lives longer than 30 days and was made without chosen scopes keeps only those it used in its first 30 days.
A tree that stops answering after a month has this cause, and chosen scopes prevent it.

**A service principal** ([page](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-m2m)): the package asks the workspace for a token of the scopes `sql` and `unity-catalog:read` and renews it a minute before its end.
The secret is sent to that one address of the workspace and nowhere else.
On a read-only connection its statements start with a second token, of the scope `sql:restricted-query`, which [Databricks describes](https://docs.databricks.com/aws/en/dev-tools/auth/scope-modifiers) as one for read-only queries.
Where Databricks gives none, nothing is started.

What the user or the principal needs:

| For | Right |
|---|---|
| Statements | CAN USE on the warehouse |
| The statements of others in the panels | CAN VIEW on the warehouse |
| The tree | USE CATALOG and USE SCHEMA |
| Rows | SELECT on the table or the view |

A right that is missing is named by the call that needs it.
A token that may not read the warehouse still connects, and Test Connection says that its state is not known.

## What is billed

- **The warehouse is billed for the time it runs**, not for each statement, and it runs on after the last one until its Auto Stop ([create a SQL warehouse](https://docs.databricks.com/aws/en/compute/sql-warehouse/create)).
  Test Connection says when that is, and warns where it never stops by itself.
- **A statement starts a stopped warehouse.**
  A click on a table or a view in the tree is a statement too: Studio opens its first 50 rows.
  So is each further page, and "Generate Count Query" once it is run.
  A serverless warehouse starts within seconds, a pro or a classic one takes about 4 minutes ([types](https://docs.databricks.com/aws/en/compute/sql-warehouse/warehouse-types)).
  Studio stops a statement at the connection's Query Timeout, 60 seconds where none is set, and the warehouse goes on starting: for a pro or a classic one, raise it to 5 minutes (300000 ms) before the first statement.
  To look at a table's columns without a statement, open its row by the arrow, or choose "View Source".
  The column profile is not offered, since it reads the whole table.
- **Everything else sends no statement**: the open, Test Connection, the lists and the columns of the tree, the source, health and the panels.
  They are requests to the workspace that name no warehouse to run on.
  Studio writes beside its Monitoring page that each refresh runs statements, as it does for every engine that is billed while it runs; here a refresh runs none.
- **A start is never sent twice.**
  The API has no key that would make two starts one statement.
  Where the answer to a start is lost, the message says that the statement may be running, and Query History in Databricks shows whether it is.
  Only a start that Databricks refused as one too many (429) is sent again, up to three times.
- **Free Edition** has one warehouse of the size 2X-Small, and a quota for the day in place of a bill ([limitations](https://docs.databricks.com/aws/en/getting-started/free-edition-limitations)).

## What it supports

- The tree: catalogs, their schemas, and the tables, views, materialized views, streaming tables, metric views, volumes and functions of each.
  It lists at most 1,000 catalogs, 5,000 schemas and 10,000 objects of a list.
  A name with a dot, a slash or a space, which Unity Catalog does not allow, is left out.
- A table's columns with their types, its primary key and its foreign keys, where the table is opened by itself; Unity Catalog's lists hold no keys.
  Databricks does not enforce these keys.
- The source: the query of a view, the body of a function, and Unity Catalog's description of each object as JSON.
  The names of the people who made it, its ids and what may sign an address are left out of it.
  The statement that makes a table is the answer of `SHOW CREATE TABLE`, which you run in the editor.
- The editor: one statement at a time, of at most 4 MiB, four at once on a connection.
- Cancel, below.
- Health, an overview of the warehouse, the statements that run now and the slowest of the last 100 finished ones.
  Without CAN VIEW on the warehouse only your own statements are among them.
  A text of a statement may hold values that its author would not show to everyone.

Agent mode and MCP are closed, and there is no plan button, no bound parameter, no transaction and no row edit.
`EXPLAIN` runs in the editor.

### Each statement runs by itself

A statement is sent without a session, so `USE`, `SET`, a temporary view and a variable are not expected to reach the next one, and the result says so.
Set Catalog and Schema on the connection, or write names with three parts.
A `BEGIN ... END` block and a procedure that holds one are refused before they are sent, because the editor cuts a text at each `;`.

### Pages

Studio adds a `LIMIT` and an `OFFSET` to a query for each page, so each page is a statement.
Without an `ORDER BY` a row may stand on two pages or on none.
A statement Studio does not page, such as `SHOW`, is cut by Databricks at the page's rows.
"Load all" asks for the whole result, of which Databricks hands out 25 MiB in this way; a larger one fails after it ran.

## Cancel

Cancel, a time that runs out and a closed connection stop the statement by its id.
Databricks only receives the stop and ends the statement later, so Studio says "cancelled" only when Databricks states the statement as cancelled, or when it was never sent.

| What happened | What the message says |
|---|---|
| Databricks states it as cancelled | The statement was cancelled; the warehouse goes on until it stops by itself. |
| It had ended before the stop arrived | Its rows are shown, with the sentence that it had already ended and that what it wrote stays. |
| No end is stated within 9 seconds of the stop | The stop is not confirmed, the statement may still run and be billed, and its id. |
| The token may not stop it | It goes on and is billed, and its id. |
| The start itself got no answer | It may be running and billed: look at Query History. |

A cancel ends the statement and leaves the warehouse running.
Where the token may start a statement and not ask for its state, the package stops it once and says what became of that, with its id.
When Studio's own process ends, a statement goes on to its end or to the [time limit](https://docs.databricks.com/aws/en/sql/language-manual/parameters/statement_timeout) set in Databricks.

## Read-only connections

With a personal access token Databricks holds no wall of its own here: the package reads each statement and refuses what it cannot tell is a read, before it is sent.
With a service principal the token of the start is one for read-only queries as well.

- `SELECT`, `WITH`, `VALUES`, `TABLE`, `FROM`, `SHOW`, `DESCRIBE` and `EXPLAIN` of one of these pass; every other first word is refused.
- So is a second statement behind a `;`, and a word that only a write needs, such as `INSERT`, anywhere outside quotes; a column of such a name is written in backticks.
- A function passes only where it is on the package's list, which puts each of the 792 names of the [function reference](https://docs.databricks.com/aws/en/sql/language-manual/sql-ref-functions-builtin-alpha) on one side.
  Refused are the functions that run other code, reach another system, write or list files, read a secret, or ask a model, and every function of your own.
- The options of a function such as `from_json` are written as `map('name', 'value')` with texts alone, and with names that lead to no address, path or secret.
- A file read by its path, options given to a table with `WITH (...)`, a name computed with `IDENTIFIER`, a row pattern with `MATCH_RECOGNIZE` and a script behind `TRANSFORM` are refused.
- So is a text that two readers of SQL take apart differently, such as a comment inside a comment, a `$$`, or a letter other than A to Z outside quotes; the message says what to change.

What this does not do: a view, a row filter or a column mask can call a function its maker put into it, and only the view's name is in the statement.
A function somebody gave the name of a keyword that takes a bracket itself, such as `when`, is not told apart from the keyword.
For a guarantee use a user or a principal that has SELECT alone.

## What the values mean

Databricks answers every value as a text and names its type.

| Type | Cell |
|---|---|
| `TINYINT`, `SMALLINT`, `INT`, `BIGINT` | a number, or its text where a number would lose digits |
| `FLOAT`, `DOUBLE` | a number; `NaN` and the infinities as their text |
| `BOOLEAN` | true or false |
| `DECIMAL` | text, with every digit |
| every other | the text Databricks sent, dates, times, `BINARY`, `ARRAY`, `MAP`, `STRUCT` and `VARIANT` among them |

A value that does not fit its type is shown as its text.
A value that is missing is null, and an empty text is an empty text.
The SQL INSERT export writes dates, times and numbers as literals of their type; a row with a value of `BINARY`, `ARRAY`, `MAP`, `STRUCT`, `VARIANT`, `INTERVAL` or a place on the map is left out and named.

## Limits

- One answer may hold 32 MiB and 3,000,000 values, and all answers of one call of the tree 64 MiB.
- A result or a table may have 100,000 columns.
- The descriptions of all tables of a schema end at 32 MiB, and the answer says how many it holds.
- A request may take 30 seconds. Four may be open for the statements, one for each, and four for everything else.
- A request that Databricks refuses as one too many (429), a start among them, is sent again after 250 ms, 500 ms and 1 s, or after the time Databricks names, and then fails.
  A read or a stop is sent again in the same way where Databricks is not available (503).
  Where Databricks names more than 10 seconds, the request fails at once; the state of a statement that runs, and its stop, are asked for again all the same, for a few seconds.

## Checking it

`bun run live:databricks` checks the package under Bun and under Node.js on its own scripted server, which needs nothing and says nothing about Databricks.
With `DATABRICKS_LIVE_HOST`, `DATABRICKS_LIVE_WAREHOUSE` and `DATABRICKS_LIVE_TOKEN` set, and `DATABRICKS_LIVE_CLIENT_ID` and `DATABRICKS_LIVE_CLIENT_SECRET` for a service principal, it then asks Databricks itself, after a question: about 40 statements that start the warehouse and run for up to 5 minutes once it runs.
With a service principal one of them would create an empty schema; it is sent with a token for reads alone, and dropped if it ran.
It prints no host, id or token.

Not measured, and first to be asked there: whether a token of `sql:restricted-query` may be asked for beside the other, and starts a read and no write; how soon a stop is confirmed; the words of a result past 25 MiB; the texts of the types that stay text; whether anything carries from one statement to the next; and whether the lists of a foreign catalog cost anything.

## Security notes

- The token and the client secret are kept out of every message, also where a server repeats them.
- They go to the configured workspace alone; an address in an answer of Databricks is never used.
