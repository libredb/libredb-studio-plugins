# @libredb/provider-zookeeper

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

- 89c438e: A new provider for Apache ZooKeeper.
  It lists the nodes level by level in the Keys panel, shows a node with its data, figures and access list, and runs ten commands of `zkCli.sh` in the editor.
  `set`, `delete` and `setAcl` ask first, and a read-only connection refuses every write before it is sent.
  A write is sent once: one that is stopped is followed to its end, and one whose connection ended is told as possibly carried out.
  It signs in with a digest, SASL DIGEST-MD5 or a client certificate, with TLS or through an SSH tunnel.
  It has been run against ZooKeeper 3.8.8, 3.9.7 and 3.10.0.
