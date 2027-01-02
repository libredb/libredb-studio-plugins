# @libredb/provider-postgres

## 0.6.0

### Minor Changes

- 4b8df75: The sessions panel names who a statement says sent it, read from the comment the sending tool wrote into it, and shows the statement without that comment.
  Slow queries are shown without such a comment and name nobody, because the server keeps the comment of a statement's first caller for everybody's calls.
  The comment at the end of a statement is read before the statement is cut to 500 characters.

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.5.14

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.5.13

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.5.12

### Patch Changes

- 633b1a5: Withdraw the transactional DDL guarantee on sessions whose server cannot reliably establish it from its `version()` response, without withdrawing ordinary transaction support.

## 0.5.11

### Patch Changes

- f4af8a3: PostGIS, pgvector and Apache AGE are listed as measured products, with notes on what differs from PostgreSQL there.
  On Apache AGE, put `ag_catalog` in the search path before you create a graph; an agent reads the label tables with SQL, since it cannot call `cypher()`, and needs no right on `ag_catalog` for it.
  An agent's session refuses the functions of PostGIS that run a name or an expression given to them as a text, `ST_MapAlgebra`, `ST_ValueCount` and `ST_FindExtent` among them.
  A running container of the `apache/age` image is found as a PostgreSQL server, as those of PostGIS and pgvector are.

## 0.5.10

### Patch Changes

- 8bc7914: Neon and Supabase are listed as measured products, with notes on what differs from PostgreSQL there.
  On Supabase, give an agent a role with SELECT alone: the `postgres` role reads past row level security, `auth.users` and the decrypted vault included.

## 0.5.9

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.5.8

### Patch Changes

- f7a1f69: Greenplum 7 is listed as a measured product, with notes on what differs from PostgreSQL there: an agent reads 0 scans for every index, foreign keys are not enforced, and the object browser leaves out external tables.
  
  Greenplum 6 is not supported: its object browser shows no columns.
  
  On Greenplum and Apache Cloudberry, an agent session now refuses a role that may INSERT into an external table or into a foreign table that takes rows.
  Give the agent a role without that right; one with SELECT alone opens as before.

## 0.5.7

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.5.6

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.5.5

### Patch Changes

- 312102f: The documents and arrays of a large result take less memory.
  They are read a part of the result at a time, as Studio takes the rows, where every row that waited was read already.
  Where the documents and arrays of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns: parsed, they could take many times the size of that text.
  The rows of an assistant's read wait as the server sent them until its statement ended, and their values are made then.
  An assistant's read counts such a row by that text too, so one close to the read's limit may be refused.
- bbbced7: An assistant's read that waits for its statement's end no longer keeps the values of the row it measured last, so many reads at once take less memory on Node.js.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.5.4

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.5.3

### Patch Changes

- 87c900d: A server that asks for a sign-in the driver does not know is a connection error of the call that opened the connection, and it names what the server asked for.
  A message of any other kind that the driver cannot read, such as an error whose fields do not end, ends its connection with an error too.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.5.2

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.5.1

### Patch Changes

- e936cf4: What a connection reads from its socket is let go of as soon as it was read, and no longer waits for the garbage collector.
  Large results read at the same time take less of the server's memory, and rows of many kilobytes are read faster.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.5.0

### Minor Changes

- 4a8611c: A row of 1 MiB and more is read in memory of its own size, which is given back once it is read; before, one of 30 MB took up to 100 MB, and now 60.
  The package says how large such a row is before it reads it, so Studio makes room for it first, and passes over one that nobody will see.
  A row larger than 64 MiB is refused only where it is asked for, once its statement ran to its end, so a transaction it runs in goes on; before, it closed the connection.
  Such a row of a `COPY ... TO STDOUT` does not close the connection either.
  A connection on which one statement read more than 4 MiB is closed after it, or after a later statement where a transaction is open on it, since the kernel keeps a large receive buffer for it in Studio's memory; what a `SET` or a temporary table left in that session ends with it.

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.4.0

### Minor Changes

- ff7fada: A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
  A statement still runs to its end, whatever part of its rows is read.
  Of a text of several statements, results after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
  A row larger than 64 MiB, which no page can show, is refused by name.
  A text that fails inside its own `BEGIN` is always rolled back at the end of its scope: the package now waits until the server has said that the transaction is still open.
  A statement that outlives the five minutes of its transaction no longer ends the transaction opened after it.
  A failure that ends its session is told once the session has ended, so the statement sent right after it gets another one; before, that one failed too.

### Patch Changes

- ff26c6f: `SELECT ... INTO` is read as the write it is.
  A grammar states with `selectInto` where a SELECT takes an `INTO`, as PostgreSQL's, SQL Server's and MySQL's now do, and `readSelectInto` finds the clause under it.
  On SQL Server such a statement is sent as written: the row bound of a page is no longer put into it, so a copied table holds every row and not the first page.
  On PostgreSQL Explain declines it and says why, since a plan measured by running the statement created the table.
  SQL Server's grammar now states that a backslash escapes no quote, so a statement with a text such as `'C:\'` is read to its end.
- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.3.2

### Patch Changes

- aaa7cae: A statement, a transaction or a maintenance run on a connection that names no database is answered as `refused-before-send` with the outcome `not-sent`.
  Studio answers it with the code `QUERY_ERROR`, where it answered `CONFIG_ERROR` and said nothing about whether the statement was sent.
  The sentence is the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.3.1

### Patch Changes

- 2d000f2: The compatibility note of PostgreSQL names the image and the version it was measured at, and no longer a compose file of Studio's repository.
- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.3.0

### Minor Changes

- 3bd9bb7: The connection dialog can fill Database from the server's own list, and says that an empty one shows every database the role can connect to.
  The notes on Materialize and RisingWave say to name a database there, since neither can list its databases on a connection that names none.
  A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.2.1

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.0

### Minor Changes

- 118f133: The agent's column read names what a column's type holds where it said `USER-DEFINED` or `ARRAY` before.
  An enumeration is given with its labels, as in `enum('new','paid')`, and an array or a type of an extension or of the database's own as it is written, as in `text[]`, `numeric(10,2)[]` or `citext`.
  An enumeration whose labels take more than 8,000 characters goes by its name, and so does a domain over one.
- 118f133: The package lists the values of the text columns that hold few different ones, for connections whose owner lets them go to the agent's model.
  They come from the server's own statistics (`pg_stats`), so no table is read, a table that was never analysed has none, and the list is as old as the last `ANALYZE`.
  A column the role may not read, a table in a schema it may not use and a table whose row security holds for it are left out.
  A column is listed only where the statistics hold as many values as they count, each on more than one row.
  A value that repeats can be listed whatever it is, a person's name or address among them, and a rare one can be missing.
  CockroachDB keeps no such statistics in `pg_stats`, so nothing is listed there.
- f0ce530: The functions an agent's read-only statement names are looked up in the server's catalog before it is sent, and some of them are refused.
  A `VOLATILE` function of the server or of an extension is refused unless the package knows that it only reads, and one of the database's own where it runs with its owner's rights or is written in an untrusted language; one that only reads can be declared `STABLE`.
  What a function of the database's own does with its caller's rights stays a matter of that role's rights.
  Refused as well are the word `DO`, a name before a parenthesis that holds anything but ASCII letters, digits, `_` and `$`, and a text that servers read differently, such as a comment right after another character or a backslash right before a quote.
  A refused statement is not sent, and the refusal says why.
  Statements in the editor are not affected.

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.1.9

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.1.8

### Patch Changes

- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.7

### Patch Changes

- 7038279: Where the server refuses an edited function or procedure, the error now points to the right place with an emoji before the fault, and in a `SQL_ASCII` database with any character outside ASCII before it.
  Until now most emoji before the fault moved the place to the left, and in a `SQL_ASCII` database each character outside ASCII moved it to the right.
- 6173858: A `json` or `jsonb` document that holds an integer past 2^53 or a number of more digits than a double keeps is answered with the server's own text beside it.
  A LibreDB Studio that reads the text writes it in the grid and in the CSV, Markdown, HTML and SQL INSERT exports, so an INSERT stores `{"n": 9007199254740993}` again, where it stored the digits as a JSON string.
  A LibreDB Studio that does not read it answers the document as before.
- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.6

### Patch Changes

- 610f4df: Pressing COMMIT after a failed statement now reports an error, because PostgreSQL rolls such a transaction back.
  Until now it said that the transaction was committed.
- 38fee87: Cache measured maintenance capabilities in memory across sessions within the Studio process using a 128-entry LRU cache keyed by effective server host, port, client database and complete `version()` text.
  Through an SSH tunnel the key uses `ctx.tunnelFarEnd`, and directly it reads `client.host` and `client.port` without keeping credentials or connection strings in the key.
  Subsequent connections to the same server reuse the cached answer (including `MAINTENANCE_UNMEASURED`) without repeating maintenance-probe SQL statements, while incomplete probes returning `undefined` or encountering unexpected errors (such as query timeouts) are not cached and retry on the next connection.
- d250d16: Where the server names the place of a fault in a statement, the error states it, as LibreDB Studio 1.3 did.
  The place is converted from the characters the server counts, or the bytes in a `SQL_ASCII` database, to UTF-16 code units, so an emoji before the fault does not move it.
  A LibreDB Studio that does not read the position answers the error as before.
- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.5

### Patch Changes

- 9b477d4: A `timestamptz` finer than a millisecond keeps its microseconds in results, and the other ISO values of its column are then written with six digits too.
  A `timestamptz` before year 1, past year 9999 or under a `DateStyle` other than ISO arrives as the server's own text, where it was NULL, an error, or a form PostgreSQL does not read back.
  An integer past 2^53 in a `json` or `jsonb` document, alone or in an array of them, arrives as its exact digits in a string, where a number could be rounded.
  An element of a `numeric[]` that a double does not keep arrives as its exact digits, where it was rounded.
  `COPY ... TO STDOUT` is refused with a sentence that says why, where it answered a success with no rows.
  The slow query panel and the health check read `pg_stat_statements` on PostgreSQL 11 and 12, and on a newer server that still has the extension's version from before 1.8.
- 46f474a: A session that opens in a `DateStyle` other than ISO, whether the server, the database, the role or the connection's own startup options name it, is switched to ISO, and the agent's read-only statements are switched inside their own transaction.
  A `timestamptz` no longer arrives as NULL there, and a `date` or a `timestamp` arrives as `2026-03-04` instead of `04/03/2026`.
  The server then also writes ISO wherever it casts a date to text in that session, in text that a statement stores and in a comparison with a date kept as text too, unless a function sets a `DateStyle` of its own.
  The order in which it reads a typed `04/03/2026` stays as it was.

## 0.1.4

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.3

### Patch Changes

- 7657666: The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.2

### Patch Changes

- f2c1c12: A connection string that names a certificate or key file with `sslrootcert`, `sslcert` or `sslkey` is refused by that parameter: set the CA, the client certificate and the client key in the connection's SSL / TLS settings instead.
  The connection's user, password, host, port, database and TLS mode come only from the connection: a connection that states no user, or a connection string that names no host, is refused before anything is dialled; one that names no port dials 5432; one that names no database opens the database named after its user; one that states no TLS mode in its SSL / TLS settings or its connection string opens without TLS; and one that states no password is refused when the server asks for one, while a server that asks for none is signed in to. Each refusal says where the value is stated, in the User or Password field, or in the connection string, which is read on its own.
  The startup options, replication, binary transfer, client encoding and TLS negotiation follow the environment Studio is started with (`PGOPTIONS`, `PGREPLICATION`, `PGBINARY`, `PGCLIENT_ENCODING`, `PGSSLNEGOTIATION`) where the connection does not state them, as the operator configures it.
  From a connection string, only the connection parameters the driver reads from one are handed on; a pool or socket option written in the string, such as `max` or `stream`, leaves the pool and its socket as Studio sets them.
  A connection string that states its own TLS with `sslmode`, `ssl` or `sslnegotiation` is refused where the connection's SSL / TLS settings choose a mode that encrypts; where they choose none, or `disable`, the string's TLS decides.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
