# @libredb/provider-mongodb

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
