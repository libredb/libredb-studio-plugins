# @libredb/provider-etcd

## 0.2.18

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.2.17

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.2.16

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.2.15

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.2.14

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.2.13

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.2.12

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.11

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.10

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.9

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.2.8

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.2.7

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.2.6

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.5

### Patch Changes

- 97d0ff0: On a read-only connection a write command is refused at once, in place of a question about a write that cannot run.
  A write that reaches a Kubernetes storage prefix or `compact_rev_key`, which is refused on every connection, is refused at once too.
  It takes a LibreDB Studio that tells the package the connection; an older one still asks first, and the write is refused when it runs, as before.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.4

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.3

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.2.2

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.1

### Patch Changes

- 6154b72: A console command that is refused without being sent is answered as `refused-before-send` with the outcome `not-sent`: one the parser refuses, a write on a read-only connection or under a protected key, a write of a key that holds a Kubernetes value or that Studio may not read, a `lease revoke` of a lease that holds a protected key or whose keys Studio may not read, and a `watch` that Query Timeout leaves no window.
  It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.
- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.2.0

### Minor Changes

- 8150097: A key's value can be saved as a file, byte for byte, also one that is not text, under the key's last segment as its name.
  A key changed while it is saved still gives the value it held when the save began, and the save is refused as changed where etcd has compacted that value away.
  A Kubernetes protobuf or encrypted value and every key under a Kubernetes secrets root stay withheld, and an agent or MCP session is refused every value.
  A host whose SDK is 0.7.0 or older refuses this manifest, which offers `objects.content` and states `hasContent`, so a host takes this release with SDK 0.8.0 beside it.
- 6d97aef: A file can be put under a key, byte for byte, also one that is not text, of at most 1,572,864 bytes, on a connection that is not read-only.
  A server's own request bound counts the key too, so an etcd with its default bound refuses a file a little below that.
  Studio says first what the key holds, and a key written, deleted or made after that look is not overwritten: the upload ends as changed.
  The value it replaces stays readable at its last revision until etcd's history is compacted, and a key that holds a lease keeps it.
  A write whose answer is lost is reported as one that may have been stored, never as failed.
  A key under a Kubernetes prefix and one that holds a Kubernetes protobuf or encrypted value take no file, and an agent or MCP session puts none.
  A host whose SDK is 0.8.0 or older refuses this manifest, which offers `objects.upload` and states `takesUpload` and `writePaths.objectUpload`, so a host takes this release with SDK 0.9.0 beside it.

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

- eb94cea: Link Studio's security controls page at its new path.

## 0.1.5

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.4

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.3

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.2

### Patch Changes

- 7657666: The package now carries its own document, `providers/etcd/docs/etcd.md`, covering its connection fields, what it supports, what it refuses, agent mode and MCP, how it was measured against a live server and its security notes.
  The README links to it.
  Some type declarations in the source are reformatted, with no change in behaviour.
  The build's check that the entry module never statically imports the SDK's gRPC modules now also recognises the SDK at its path inside this repository.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
