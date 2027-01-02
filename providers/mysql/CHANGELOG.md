# @libredb/provider-mysql

## 0.6.0

### Minor Changes

- 4b8df75: The sessions panel names who a running statement says sent it, read from the comment the sending tool wrote into it, and shows the statement without that comment.
  The comment at the end of a statement is read before the statement is cut to 500 characters.
  A session that runs a prepared statement, whose command is `Execute`, counts as active now and no longer as other.
  The panel's own statement is one of them, so an idle server shows one active session.

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.5.3

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.5.2

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.5.1

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.5.0

### Minor Changes

- 89ff4ea: Require TLS (`require`) on container-discovered MySQL and Percona connections; MariaDB and MySQL-compatible state no TLS mode and connect without TLS.
  Under `require`, servers without TLS 1.2 are refused: MySQL 5.6 offers no TLS (`HANDSHAKE_NO_SSL_SUPPORT`), and MySQL community builds before 5.7.28 (measured on 5.7.27) offer only TLS 1.0 and 1.1 (`ERR_SSL_UNSUPPORTED_PROTOCOL`).
  Measured on 5.7.28 and 5.7.44, MySQL 5.7.28 and later offer TLS 1.2 and sign in under `require`.
  To connect to a refused server, add it by hand with New connection and SSL / TLS `disable`.
  A host needs SDK 0.14.0 or later, as it does since 0.4.0.

## 0.4.7

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.4.6

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.4.5

### Patch Changes

- 84738ed: The `JSON` documents of a large result take less memory.
  They are read a part of the result at a time, as Studio takes the rows, where every row that waited was read already.
  Where the documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns: parsed, they could take many times the size of that text.
  A statement that ended its transaction is told so where a document of its small answer cannot be read too.
  The rows of an assistant's read wait as the server sent them until its statement ended, and their values are made then.
  An assistant's read counts such a row by that text too, so one close to the read's limit may be refused.
- 46d8cb5: An assistant's read that waits for its statement's end no longer keeps the values of the row it measured last, so many reads at once take less memory on Node.js.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.4.4

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.4.3

### Patch Changes

- 87c900d: An agent's read-only statement is sent only when it begins with a word that reads: `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `DESCRIBE`, `DESC`, `EXPLAIN` or `ANALYZE`, or with a bracket around a query.
  An agent's session on SingleStore is refused by name, as one on Dolt or Percona Server is.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.4.2

### Patch Changes

- 3262724: Dolt 2.9.1 and GreatSQL 8.4.4-5 are listed as measured products, each with what differs there, and the overview names them instead of calling both MySQL.
  Agent sessions are refused on Dolt by name; on GreatSQL they stay open, and their read-only boundary was measured there.
  A server that does not answer `@@version_comment`, or answers it empty, is refused under the agent profile as well unless its version names MariaDB, since some products name themselves only there.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.4.1

### Patch Changes

- 4092f0d: A result that is still being read when its transaction is let go of, five minutes after the BEGIN or as the session closes, ends with its page also where the statement ended the transaction itself.
  The page then sent a second ROLLBACK behind the one that closes the connection, and could wait for its answer for ever.
- 6edc81e: The package now bundles mysql2 3.27.0.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.4.0

### Minor Changes

- c09f868: A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
  A statement still runs to its end, whatever part of its rows is read.
  Of a `CALL` or a text of several statements, results after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
  A row of 1 MiB and more is read in memory that is given back at once: the package says how large it is before it reads it, so Studio makes room for it first, and passes over one that nobody will see.
  A row larger than 64 MiB, which no page can show, is refused by name where a page asks for it, once its statement ran to its end.
  The agent's read refuses such a row that is over its byte budget before it is read, fails where its connection is lost in the middle of a result instead of waiting forever, and says so where a statement answers more than one result.
  It answers a statement that has no result, such as `DO 1`, as one without rows, where it failed before.
  A connection on which one statement read more than 4 MiB is closed after it, or after a later statement where a transaction is open on it, since the kernel keeps a large receive buffer for it in Studio's memory; what a `SET` or a temporary table left in that session ends with it.
  Where the server's `net_write_timeout` is shorter than 30 seconds past the connection's statement timeout, each connection sets that number for its own session, so the server waits for rows that have not been asked for yet.

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.3.3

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

- aaa7cae: A statement refused because its values cannot be written into its text, on a server that cannot prepare statements, is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the server.
  A value refused after the server refused to prepare the statement is a query error, as before.
  The sentences are the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.3.1

### Patch Changes

- 2d000f2: The compatibility note of MySQL names the image and the version it was measured at, and no longer a compose file of Studio's repository.
  The document names the package's own compose file and seed scripts for the live checks.
- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.3.0

### Minor Changes

- 63950cc: A connection may leave Database empty: it then opens with no database selected, where the package refused the connection before, and monitoring covers every database the account can read, except the server's own.
  The health check of such a connection adds up no sizes and answers `N/A` for the database size.
  A Database typed beside a connection string is now opened instead of the one the string names; the session ignored it before.
  Monitoring now works on the database a connection string names.
  Analyze, Optimize and Check run on the database the request names, else on the connection's own, and a `USE` typed in the console cannot send them to another one: the statement then writes the database in front of the table.
  They are refused where neither the request nor the connection names a database; ending a connection still works.
  A completion in the editor writes a table outside the connection's own database as `crm.orders`, and every table that way where the connection names none, until a `USE` typed in the console selects one.
  The connection dialog can fill Database from the server's own list, and says what an empty one means.
  A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.2.8

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.7

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.2.6

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.5

### Patch Changes

- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.2.4

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.2.3

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.2.2

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.2.1

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.2.0

### Minor Changes

- d58da52: The package now bundles mysql2 3.26.6, which no longer fetches the server's RSA public key over a connection without TLS, so a caching_sha2_password or sha256_password account whose hash the server has not cached is refused there, with a message asking for an SSL / TLS mode of require or stricter.
  On a server that cannot prepare statements, a ? inside a double-quoted string or after a # comment is no longer read as a placeholder.

## 0.1.2

### Patch Changes

- bb34194: A connection string is refused where the connection's SSL / TLS settings choose a mode other than `disable`: connect on Host and Port to use that mode, or choose `disable` and set TLS with the string's `ssl` parameter. Where the settings choose no mode, the string's own `ssl` decides.
  A connection string with a TLS parameter the driver does not read, such as `ssl-mode`, is refused with a sentence that says to set TLS with the string's `ssl` parameter, or to connect on Host and Port.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
