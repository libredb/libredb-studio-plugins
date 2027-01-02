# @libredb/provider-mssql

## 0.4.11

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.4.10

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.4.9

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.4.8

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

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

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.4.4

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.4.3

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.4.2

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.4.1

### Patch Changes

- 6edc81e: The package now bundles mssql 12.8.9, with tedious 20.6.0 as before.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.4.0

### Minor Changes

- 6cfd328: A result is read from the server as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
  A batch still runs to its end, whatever part of its rows is read.
  Of a batch with several results, the ones after the first are counted and not kept once they pass 256 KiB or 10,000 rows together.
  A commit or a rollback waits for a result of its transaction that is still read, and closing the session cancels that result and rolls the transaction back; before, the driver refused them and kept the connection and the transaction.
  A value of 32 MiB or more, which no page can show, is refused by name, and the server sends at most 64 MiB of one value to an editor's session.
  An agent's read holds no more rows than its byte budget allows while it is measured.
  A connection on which one batch or one transaction read more than 4 MiB is closed after it, or after a later batch where a transaction is open on it, since the kernel keeps a large receive buffer for it in Studio's memory; what a `SET` or a temporary table left in that session ends with it.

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
- 28a5c69: The package now bundles tedious 20.6.0, with mssql 12.8.4 as before.
  It holds the driver's fixes of CVE-2026-150442, GHSA-wwm4-gmj2-446j and GHSA-wj7m-ffj3-574h.
  A server that offers no encryption is now refused, unless the connection's TLS mode is `disable`.
- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.3.2

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.3.1

### Patch Changes

- 2d000f2: The compatibility note of SQL Server 2022 names the image and the version it was measured at, and no longer a compose file of Studio's repository.
- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.3.0

### Minor Changes

- 3bd9bb7: A connection may leave Database empty: the server then opens the login's default database, usually `master`, where the package refused the connection before.
  A login whose default database cannot be opened reads the server's own reason, `Cannot open user default database. Login failed.`, instead of a failed login.
  Update Statistics, Check Database and Rebuild Indexes are refused on a connection that names no database, on one table as well; ending a session still works.
  Where the connection names no database, the agent profile's refusal over a missing `SHOWPLAN` says that the login's default database was checked, and how to repair it.
  The connection dialog can fill Database from the server's own list, and says what an empty one opens.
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

- e9dae6f: An agent's read-only statement reads only what the server's databases hold.
  A statement that uses `OPENQUERY`, `OPENROWSET`, `OPENDATASOURCE` or `NEXT VALUE FOR`, or that calls a system function not known to only read, is refused.
  So is one with a comment right after another character, or with a `$` that has no digits right after it.
  A table of a linked server is still read by its four-part name.
  A refused statement is not sent, and the refusal says why.
  Statements in the editor are not affected.

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.1.8

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.1.7

### Patch Changes

- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.6

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.5

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.4

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.3

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.1.2

### Patch Changes

- d58da52: The package now bundles mssql 12.8.4, with tedious 20.3.0 as before.
  A refused login that tedious reports as several errors at once now carries the first error's code and message.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
