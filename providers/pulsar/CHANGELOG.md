# @libredb/provider-pulsar

## 0.1.7

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.6

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.5

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.4

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.3

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.2

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.1

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.0

### Minor Changes

- ca29dbe: A new provider for Apache Pulsar, over its admin REST API.
  It lists tenants, namespaces and topics with their storage, subscriptions, settings and schema, and runs one JSON read request at a time: the messages of a topic or of one partition from the start, the end, an id or a time, and its subscriptions.
  Batches are taken apart, and compressed, chunked, encrypted and transactional messages say what they are.
  It signs in with a token, a user and password or a client certificate.
  It only reads, and it asks for a topic's settings first: where the server may delete something once the topic is open, a read needs `"mayOpen": true`, which is confirmed before it runs and which a read-only connection does not take.
  It has been run against Pulsar 4.0.15, 4.2.6 and 5.0.2.
