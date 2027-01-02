# @libredb/provider-nats

## 0.1.8

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.7

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.6

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.5

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.4

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.3

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.2

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.1

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.0

### Minor Changes

- b6ca217: A new provider for NATS with JetStream.
  It lists streams, key-value buckets and object stores with their settings, state and consumers, and runs one JSON read request at a time: messages by subject from the start, the end, a sequence or a time, the subjects of a stream, consumers, the keys and the history of a bucket, and the objects of a store.
  It signs in with a user and password, a token, a credentials file, an NKEY seed or a client certificate, over TLS after the greeting or first.
  It only reads: it creates no consumer and acknowledges nothing, and a read misses and repeats no message while other clients store and delete.
  It has been run against NATS 2.11.17, 2.14.11 and 2.15.4.
