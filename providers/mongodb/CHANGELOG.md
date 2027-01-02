# @libredb/provider-mongodb

## 0.4.12

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.4.11

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.4.10

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.4.9

### Patch Changes

- 663ff0f: Percona Server for MongoDB is listed as a measured product, with notes on what differs from MongoDB there.
  A running container of the `percona/percona-server-mongodb` image is found as a MongoDB server.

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

- b5cb833: A large result takes less memory, and a document of very many items can be shown.
  
  - The documents of a large result wait as the server sent them, and their values are made only as LibreDB Studio takes their rows.
  - A document whose fields hold more than 250,000 items together shows its nested documents and lists as their JSON text, with nothing left out, and the result says in which columns.
  - `findOne` answers its document, and `distinct` its values, in the same way as `find`.
  - The documents of an assistant's read wait in the same way until its session ended, and the values of its `distinct` count by the bytes the server sent, as the documents of its `find` do.
  - A field named `__proto__` is shown as any other.
  - A list of lists in a field named `constructor`, `toString` or as another member every object has is shown as its values, not as its bytes.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.4.4

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.4.3

### Patch Changes

- 87c900d: A `$numberInt` or `$numberDouble` that is not written as such a number, such as `{"$numberInt": "abc"}`, is refused before anything is sent, as a `$numberLong` is.
  A `$numberInt` such as `"1.5"` or `"1e3"` is refused too, where it was read as 1.
  A `$numberDouble` written as a bare number past the largest double, such as `{"$numberDouble": 1e400}`, is Infinity, as its text is.
- 37f509e: A typed value that is not written as its type is refused before anything is sent, with a sentence that names it: a `$numberInt` outside 32 bits, a `$date` written year first whose month does not have the day, a `$binary` whose `base64` or `subType` is not written as such, a `$timestamp` whose `t` or `i` is not a whole number, and a `$minKey` or `$maxKey` with a value other than 1.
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

- 6edc81e: The package now bundles mongodb 8.0.0, with bson 8.0.0.
  A reference whose `$ref` holds a dot now shows the collection name as it is stored, no longer split into a database and a collection.
- a473dbd: A regular expression JavaScript cannot build, such as `(?i)^vip`, no longer fails the read it is part of.
  One in a document kept its collection from opening and every collection's columns from being read, one in a view or a validation rule kept the whole database from being listed, and one in a query left the slow queries and the active sessions empty.
  A regular expression is now shown with the options the server holds: `s` was shown as `g`, while `x` and the letters `g` and `y`, which MongoDB's older shell wrote, were left out.
  A document's date outside JavaScript's range is shown as `<Date: out of range>`, where it failed the read.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.4.0

### Minor Changes

- a381af3: The documents of a `find` and an `aggregate` are read from the server as Studio asks for them, so a large result takes no more memory than the page that shows it; before, every document of it was held at once.
  Each reply of the server after the first is asked for as many documents as take about 1 MiB in the driver, by those in the reply before it, and up to 4 MiB once that much of the result was read, so a result that waits for its reader holds little beside its page.
  The first reply holds 101 documents, and a reply whose documents turn out larger than the ones before them holds more; the server ends either at 16 MiB.
  The columns are the keys of the documents read first, and a later document adds the keys that none before it had (`RowBatch.newColumns`).
  A larger answer states its row count once its last document was read.
  A document with a key such as `constructor`, which every JavaScript object has, no longer has the documents without it refused.
  With `raw=true` in the connection string a `find` and an `aggregate` answer the members of their documents, no longer the bytes.

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.3.0

### Minor Changes

- a10385b: A database chosen from the server's list no longer moves the login.
  Where a user is typed and Authentication Database is empty, the connection dialog writes into it the database the connection named when the list was read, or `admin` where it named none.
  A Studio whose SDK is older than the first one with `connection.dialog.loginContainer` refuses this manifest.

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.2

### Patch Changes

- aaa7cae: A console request the package refuses, such as broken JSON or an operation it does not know, is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the server.
  The sentences are the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.1

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.0

### Minor Changes

- 3bd9bb7: The connection dialog can fill Database from the server's own list, and says that an empty one opens `test`.
  A login refused on a connection that names a database and no Authentication Database says in which database the user was looked up, and the Authentication Database box no longer shows `admin` in grey while it is empty.
  A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.

### Patch Changes

- e8d590e: A MongoDB database whose name holds a `%` or a `#` is opened by that name, where the driver read the character as part of the address before.
  A Database Name that holds a `?` is refused: the driver read what follows as options before, and options go into the connection string.
  A database named in a connection string is opened under its decoded name, where the session used the name as written.
- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.1.10

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.1.9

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

- 7657666: Some type declarations in the source are reformatted, with no change in behaviour.
  The build reads TypeScript's compiler API from `@typescript/typescript6`.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.2

### Patch Changes

- f2c1c12: A connection string that names a file with `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile`, in any letter case, is refused by that parameter: set the CA, the client certificate and the client key in the connection's SSL / TLS settings instead.
  A pasted connection string that names a file with `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile` is refused in the same words, and the paste box is cleared.
  A connection string that signs in with `MONGODB-AWS` or `GSSAPI`, or whose `authMechanismProperties` names `ENVIRONMENT` for `MONGODB-OIDC`, is refused before a client is made: Studio signs in to MongoDB only with the credentials the connection states, its user and password, or a client certificate set under SSL / TLS.
  A connection string that turns off the check of the server's name with `tlsAllowInvalidHostnames=true` or `tlsInsecure=true` is refused where the connection's SSL / TLS settings choose `verify-system` or `verify-full`, which check it; a pasted string with `tlsAllowInvalidHostnames=true` reads as `verify-ca`.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
