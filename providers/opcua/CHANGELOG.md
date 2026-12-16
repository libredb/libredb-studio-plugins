# @libredb/provider-opcua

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

- d58da52: The package now bundles node-opcua-client 2.194.0, with node-opcua-certificate-manager and node-opcua-transport 2.193.0.
  An answer whose sequence header the library does not expect now fails its read at once, naming the broken connection, instead of waiting out the transaction timeout, and the next read is answered on a new channel.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
