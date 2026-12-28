# @libredb/provider-mssql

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
