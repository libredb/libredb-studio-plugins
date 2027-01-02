# @libredb/provider-redis

## 0.2.10

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.2.9

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.2.8

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.2.7

### Patch Changes

- 9d2f5a6: FalkorDB 6.4.2, Redict 7.3.6 and Kvrocks 2.17.0 are listed as measured products, each with its notes.
  The object tree opens on Kvrocks: where the server has no setting `databases`, its own `redis-databases` gives the number of databases.
  Container discovery finds a FalkorDB, with the password of `VALKEY_ARGS` or `REDIS_ARGS`, and a Redict.

## 0.2.6

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.2.5

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.2.4

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.2.3

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.2

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.1

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.0

### Minor Changes

- 4d2f113: A large reply is read from the server as Studio asks for its rows, so it takes no more memory than the page that shows it.
  Each console command has a connection of its own while it runs, so a long one no longer keeps the other commands and the object tree waiting; a session opens at most 10 of them.
  A `MULTI` left open belongs to the run that opened it, and the end of another user's run no longer discards it; the keys a `WATCH` names are watched for that run as well.
  A value larger than 32 MiB is not read: the command says that it ran, how large the value is, and how to ask for a part of it.

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.1.16

### Patch Changes

- 6edc81e: The package now bundles ioredis 6.2.0, with the same patch as before.
- bd38624: The console refuses `BLMOVEM` (Redis 8.10) and `BZMOVE` (Redis 8.12), as it refuses the other blocking commands: either one held the connection every user of a stored connection shares, so every later request waited behind it.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.1.15

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.1.14

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.1.13

### Patch Changes

- aaa7cae: A command the package refuses, such as `SUBSCRIBE`, a second command or broken JSON, is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the server.
  The sentences are the same.
  
  A JSON command of the wrong shape is refused the same way, with a sentence that says the shape.
  Refused now are a `command` that is not a string, an `args` that is not a list, and an object or a list two levels down among the arguments.
  Before, `{"command":"DEL","args":"key"}` deleted the keys `k`, `e` and `y`, an object was stored as `[object Object]`, and an `args` of `0`, `false` or `""` was dropped.
  Numbers, booleans, `null` and a list among the arguments are sent as before, and the console, the confirmation and the event log read a JSON command the same way.
  A number among the arguments no longer breaks `XREAD`, `XREADGROUP`, `CLIENT` and the commands whose reply is read by an option, such as `ZRANGE`.
  The confirmation reads a command word as the check for the shared connection does.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.1.12

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.1.11

### Patch Changes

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

- 50061be: On Node.js 26.15.1 and later, a TLS record the client cannot decrypt again fails the command in flight, or the connect, with the TLS error itself.
  Node now destroys the socket after such an error, and the package failed the command as "Connection is closed." instead.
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

- d58da52: The package now bundles ioredis 6.1.1, held to the RESP2 wire protocol it was measured on, with Studio's patch narrowed to the two defects 6.1.1 still has, and without redis-parser and cluster-key-slot.
  After a Sentinel failover the session's connection now reconnects to the master the sentinels name, where it used to end and be reopened on the next command, and a dropped connection is retried with ioredis 6's backoff of up to about 5 seconds.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
