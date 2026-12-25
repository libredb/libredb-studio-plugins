# @libredb/provider-mysql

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
