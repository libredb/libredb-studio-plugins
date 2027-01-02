# @libredb/provider-oracle

## 0.2.14

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.2.13

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.2.12

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.2.11

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.2.10

### Patch Changes

- d396f9d: A large result is read from the server as Studio asks for its rows, so it takes no more memory than the page that shows it, and its first rows come sooner.
  A row of more than 32 MiB is refused with a sentence that says how to read a part of it.
  
  A statement that follows a cancelled one no longer fails with ORA-01013.
  Leaving a page ends the query behind it, unless that declares a function of its own.
  
  An agent's read stops once it is past its byte budget.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.2.9

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.2.8

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.7

### Patch Changes

- d8708a0: In Thin mode, a TLS connection that carries a CA certificate opens.
  The driver took the certificates and the key, handed to it as one text, as the client certificate, its key and the CA alike, so nearly every such connection failed before the server was asked for anything (NJS-505), with a client certificate as without.
  Now the CA certificate checks the server, and a client certificate is shown with its key.
  Without a CA certificate the runtime's own authorities check the server beside a client certificate too, where only that certificate was trusted.
  Each field is read for what it is for alone, whatever else was pasted with it.
  A client certificate without its key, a key without its certificate or of another one, a key that needs a passphrase, and a certificate field that holds no certificate are refused by name.

## 0.2.6

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.5

### Patch Changes

- da72de5: The driver, node-oracledb, moves from 26.1.0 to 26.2.0, in Thin mode and in Thick mode.
  In Thin mode, an `EXPLAIN PLAN` statement may hold bind placeholders: the driver no longer asks for their values, and refuses values handed to it for one (NJS-205).
  In Thin mode, each new connection of the pool looks the server's host name up again, where the pool kept the address it found when it opened, so a server that moved to another address is found without reconnecting.
  A refusal by the proxy a connect string names now reads "through a proxy" rather than "through a web proxy" (NJS-504).
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.4

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.2.3

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.2.2

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.2.1

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.0

### Minor Changes

- 57ce233: A connection that leaves Database Name and Service Name empty lists the containers of its server, the root and every open pluggable database, and opens each through its service name.
  A user who may not list them reads which grants are missing, instead of an empty list.
  Such a connection still opens the service `ORCL` first; where the listener does not know it, it now opens the listener's default service, so it works on Oracle Free, and statements there ask for a container.
  If your saved connection names neither and `ORCL` is the root of a container database, statements now ask for a container too: choose one, or write `ORCL` in Database Name to keep the connection as it was.
  A Database Name or Service Name of only white space now counts as empty, so a connection whose blank name reached the root until now asks for a container as well.
  A connection that names a database, a service or a connection string is unchanged.
  The connection dialog can fill Database Name from the server's own list.
  A Studio whose SDK is older than the first one with `connection.serverLevel.alsoNamedBy` refuses this manifest.

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.1.13

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.1.12

### Patch Changes

- e8d590e: A Service Name, or a Database Name that stands in for it, that holds a `?`, a `(` or a `)` is refused with the field to correct, since the character belongs to a connect string and not to a service name.
  The driver read what follows a `?` as options of the connect string before.
- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.1.11

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.1.10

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

- 3bebdef: A comment in Thick mode's loader, `dist/oracledb/thick-addon.cjs`, states why the file uses `require()`.
  Nothing it does changes.
- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.7

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.6

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.5

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.4

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.1.3

### Patch Changes

- d58da52: The package now bundles node-oracledb 26.1.0, with the same three transport fixes patched in.
  A connect string that asks for token authentication (TOKEN_AUTH) is refused, since the driver would read the token from the machine Studio runs on, and one that asks for encryption-only TLS (USE_EZ_TLS) is refused beside an SSL / TLS mode that encrypts, since the driver would then check no certificate.

## 0.1.2

### Patch Changes

- f2c1c12: A connect string that names a wallet directory, as Easy Connect's `wallet_location` or a descriptor's `MY_WALLET_DIRECTORY` or `WALLET_LOCATION`, in any spelling the driver reads, is refused: set the certificates in the connection's SSL / TLS settings instead. `SYSTEM`, which names the system's trust store, is accepted.
  Where the connection's SSL / TLS settings choose a mode that encrypts, a connect string that does not ask for TCPS (an Easy Connect string without `tcps://`, a descriptor with an address not over TCPS, or a TNS alias) is refused; and where the mode checks the server's name, a connect string that turns that check off (`SSL_SERVER_DN_MATCH` off or `SSL_ALLOW_WEAK_DN_MATCH` on, in any spelling the driver reads) is refused. Where the settings choose no mode, the connect string decides.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
