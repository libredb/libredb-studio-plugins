# Manticore Search

`@libredb/provider-manticore` runs SQL on Manticore Search over its HTTP port, 9308, and shows its tables.
The package has been run against Manticore 27.1.5, 29.9.0 and 32.1.3.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The HTTP port, default `9308`. The MySQL port 9306 is not used. |
| `user`, `password` | A user of the server. Both empty only for a server that asks for none. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A server asks for a user and a password where `auth = 1` stands in its configuration, and nobody is asked otherwise.
Test Connection says so, and it says so too where a server answers without the user you gave.
For a connection that only reads, make a user with the right `read` and no other.
With `ssl_cert` and `ssl_key` in its configuration the server's port speaks TLS.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
An address has no path, and a server holds one list of tables, so there is no field for a database.

## What it supports

- The tree: tables, distributed tables and percolate tables, at most 10,000 together, with their columns.
  Its indexes are the ones the server lists for the columns of a table.
- A source: the statement the server writes for a table, with the settings that are not at their default.
- Pages, "Load more" and Cancel.
- Health, an overview, the first 200 tables with their rows and sizes, and the connections that work now.

The overview shows its figures, and Sessions its list, where the user has the right to them.
The key of each table is its `id`.
A cell of the grid is not edited, because Manticore does not compare a number with a quoted text in an `UPDATE`.
To change a row, write `UPDATE t SET n = 5 WHERE id = 1` with bare numbers, or `REPLACE INTO` with the whole row where a text field changes.
The column profile is not offered, because the server counts no single column and knows no null in one.
Studio's import is not offered either, because it writes an empty cell as `NULL`, which the server does not take in an `INSERT`.
Agent mode and MCP are closed: the server has no way to run one statement as a read.

## Statements

The editor sends one statement at a time, each over a connection of its own.
A setting of a session would hold for nothing, so `SET`, `BEGIN`, `COMMIT`, `ROLLBACK`, `USE` and `LOCK` are refused before they are sent.
For one search, write its settings behind `OPTION`; `SET GLOBAL` is sent, after a confirmation.

Manticore reads some signs in its own way, and its second process, Buddy, reads some of them in another.
A text both do not read alike is refused before it is sent:

- `--`, `#` and `//` start no comment, and `/*! ... */` is one: write `/* ... */`, with a space at both ends.
- A text stands in single quotes, never in double ones.
- A name in backticks holds letters, digits, `_`, `.`, `:`, `@` and `$`.
- A space that is no plain space, a byte order mark or another character nobody sees stands only inside quotes.
- A second statement behind a `;` is not sent.

LibreDB Studio does not open the server's internal tables, those written with `.@` or `@@system.`, and refuses a `SELECT` with such a name in a quoted value outside of `MATCH`, and a `REPLACE ... SELECT` with one in any.

Some things to know before a statement is run:

- An `INSERT` into a table that is not there makes it, with types guessed from the values, so a misspelt name is a new table.
- `UPDATE` changes attributes and no full-text field.
  It takes no other name for its table, so `UPDATE t x SET ...` is refused before it is sent.
- 27.1.5 takes no other name for the table of a `SELECT`.
  The name `t` beside a quoted text with a point or the word `t` in it is refused on every version: write the table without another name, and `*` for `t.*`.
- `UPDATE t SET n = '7'` changes nothing where `n` is a number, and says 0 rows.
- `ORDER BY` needs `ASC` or `DESC` behind each column.
- `REPLACE`, `ATTACH`, `IMPORT`, `OPTIMIZE`, `FLUSH`, `FREEZE`, `UNFREEZE`, `RELOAD`, `BACKUP`, `RESTORE`, `KILL`, `PURGE`, `TOKEN`, `JOIN CLUSTER`, `EXIT CLUSTER`, `SET GLOBAL`, `CALL CHAT` and `CREATE` of a user, a cluster, a function, a plugin or a source ask for confirmation in Studio, beside the statements it always asks for.
- Buddy carries out some statements, such as `REPLACE INTO ... SELECT`, `SHOW VERSION` and a search with `fuzzy=1`, and they fail on a server that runs without it.
  The server then answers with its own error for the text, and it does the same where Buddy stops on the way, so the message of such a write says that it may have been carried out.
  `REPLACE INTO ... SELECT` writes the values anew, so check a copy of texts with line ends.

### Pages

Manticore answers 20 rows where a search has no `LIMIT`, and never more than `max_matches`, 1,000 unless it is given.
A search without a `LIMIT` gets the one of the page, and `max_matches` where the page needs more than 1,000 rows and the search does not set it.
A search with a `LIMIT` of its own, one over a sub-select and every other statement is sent as it is, without a page.
Behind a search the package asks `SHOW META`, and where more rows were found than the server kept, a notice says how many.
The server keeps `max_matches` groups at a time, so with more groups than that a `GROUP BY` counts and sums only what it kept: a notice says so, and `OPTION max_matches=` with a larger number gives the whole figures.
A `FACET` answers further results, of which LibreDB Studio shows none yet: a notice says how many came, and `SELECT g, COUNT(*) FROM t GROUP BY g` gives the same counts as a search of its own.
An error of the server may quote the `LIMIT` or the `SHOW META` that was added.

Each page runs the search again, so add `id ASC` as the last column of `ORDER BY`: rows that are equal in the others may otherwise show twice or not at all.
The server holds every row up to the end of a page in memory, so no page ends behind row 1,000,000.
Go on with `WHERE id > the last one ORDER BY id ASC` from there.

### Cancel and time

The server goes on with a statement whose connection is closed.
Cancel ends a search with `KILL`, which needs the right `write`.
Without that right the connection is closed, and the message says that the server may go on with the search until it ends.
The message says the same where the search has not answered within two seconds of the `KILL`, or before the end of its time.
That is so for a long search Buddy carries out, such as one that compares a number with a quoted text, since `KILL` does not reach it.
A search that was cancelled shows no rows, since the server answers a part of them without saying so.

Nothing ends a write.
Cancel waits up to 10 seconds for its answer, and shows what the write did, with a notice that the stop came too late.
Where no answer comes by then, or a connection breaks, the message says that the statement may have been carried out.
No statement is sent a second time.
The time of a statement is what Studio waits for, or the connection's statement timeout where that is shorter, and it ends a statement in the same way.

## What the values mean

- A whole number keeps every digit: one that a JavaScript number cannot hold is shown as its digits.
- An `id` above 9223372036854775807 is shown below zero, as the server answers it.
- A `float` holds 32 bits and arrives with a few decimals, so a very small one shows as 0; infinities and `nan` are shown as the server's words.
- A stored attribute has no null: one that was never written reads as 0 or as an empty text.
  A null in a result is a missing member of a JSON column or a row a `LEFT JOIN` found no match for.
- `bool` is shown as 0 or 1, and a `timestamp` as its Unix seconds.
- `multi` is shown as `1,2,3`, and `json` as the text the server writes, whatever their size.
- A text field that is indexed and not stored is not in the answer of `SELECT *`.

Behind a `LEFT JOIN` without a match the server leaves the values of the joined table out and does not say which.
Write its columns last and without `AS`, or take `SELECT *`; where the package cannot tell which are missing, it shows an error and no rows.

## Read-only connections

With Read-only on, the package sends only the statements it knows as reads, and refuses every other one before it is sent.
These are `SELECT`, `DESC`, `EXPLAIN QUERY`, most forms of `SHOW`, and `CALL` of `KEYWORDS`, `SUGGEST`, `QSUGGEST`, `PQ` and `SNIPPETS`.
Such a statement is refused too where it names

- a function that is none of the server's own, as one an administrator has loaded,
- a setting that loads a library or opens a file of the server: `token_filter`, `load_files`, a ranker of another name,
- a search by a text the server turns into a vector, `HYBRID_MATCH` and `KNN` with a quoted text, for which it may send the text to another service,
- one of the settings and searches above, or a statement behind a `;`, inside a quoted value of a `SELECT`. What `MATCH` searches for is not looked at, unless it holds a quote.

`SHOW TOKEN`, `SHOW SETTINGS`, `CALL AUTOCOMPLETE` and `SLEEP` are not among the reads.
The list is that of 27.1.5, 29.9.0 and 32.1.3, so a function a newer Manticore has is refused until the package knows it.
Give such a connection a user with the right `read` alone as well.

On a connection that may write, a statement can reach what is not a table: `CREATE FUNCTION ... SONAME` loads a library, `IMPORT`, `BACKUP` and `RESTORE` read and write files of the server, `CREATE SOURCE` reads from a broker, a distributed table with an `agent` asks another server, and a table with a model may ask an outside service.

## Limits

- A statement may hold 1 MiB.
- An answer of the editor may hold 32 MiB, 5,000,000 cells, 1,100,000 rows, 10,000 columns and 100 results, and is read whole before it is shown.
- An answer to the tree, a source or a panel may hold 8 MiB, and those to one call 32 MiB together.
- Columns are read for the first 200 tables of a kind at once, or for those whose answers stay within these 32 MiB.
- A text of the server that is longer than 64 KiB is not quoted in a message, and one longer than 2,000 characters is cut.
- A request of the tree or a panel may take 30 seconds.
- 4 requests of the tree and the panels are open at once, one connection for each statement of the editor, and 2 more that end one.

## Measured against live servers

`bun run live:manticore` starts the images the manifest names as tested, one after the other, and checks the built bundle under Bun and under Node.js: on a server that asks nobody, on one with users, and on one whose port takes TLS alone.
It reads every type, meets each row of twelve pages once, compares random searches with what the server answers to them as typed, runs 42 kinds of reads and 44 kinds of other statements on a read-only connection, and stops a search and a write in each order, looking at what the server holds afterwards.
Its `--capture` option writes the answers the tests replay.
The image sends telemetry to its makers unless `telemetry = 0` stands in the configuration; the check switches it off.
Another version connects with a caution.
Not measured: a cluster, a distributed table over another server, a plain table built by `indexer`, a client certificate, and a server of 10,000 tables.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- Test Connection asks once without the password whether the server answers then too; no other request goes without it.
- No text of a statement is written to a log by the package.
