# @libredb/provider-kubernetes

## 0.2.19

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.2.18

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.2.17

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.2.16

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.2.15

### Patch Changes

- e39949f: A list takes less memory: of each object only what the statement shows is kept, `-o json` and `-o yaml` write each page's documents as it is read, and stop at the page that passes 16 MiB.
  An answer of more than 4,194,304 values, or of more than 1,000,000 lists and objects, is read in a smaller page or refused, and the rows of one list may hold 32 MiB together.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.2.14

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.2.13

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.12

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.11

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.10

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.2.9

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.2.8

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.2.7

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.6

### Patch Changes

- aaa7cae: A `get`, `describe` or `logs` whose object name no request can carry, such as `kubectl get pod Bad_Name` or `kubectl get configmap a,b`, is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the cluster.
  Every name of the command is now checked before its first request, so `kubectl get pod web Bad_Name` no longer reads `web` first.
  The sentences are the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.5

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.4

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.2.3

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.2

### Patch Changes

- 385f025: A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is a `--request-timeout` past the connection's query timeout, a watch the query timeout leaves no room for and a page past the last row Studio lists.
  Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the statement may have run.
- 70f11a0: After the server refuses a request that carried a body, the next request goes out on a new connection.
  It could wait for its time limit on the old one, where the server had left the refused body unread and the connection open.
- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.2.1

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.0

### Minor Changes

- e4854c7: A manifest's row action states `activates` only as true, and leaves it out where activating a row opens the object's source, which is what most row actions do.
  A manifest that states it as false is refused as `default-stated`, and SDK 0.7.0 or older refuses one that leaves it out as `missing-key`, so a host takes this SDK release and this Kubernetes release together.
  A composed object model still states it for each action, as true or false.
  Breaking: `KindRowAction` has `activates` as true or absent, no longer a boolean, so code that is handed a composed model's action takes `ComposedRowAction`, which `@libredb/provider-sdk/manifest` now exports.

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

- 7657666: The package now carries its own document, `providers/kubernetes/docs/kubernetes.md`, covering its connection fields, what it supports, what it refuses, agent mode and MCP, how it was measured against a live server and its security notes.
  The README links to it.
  Some type declarations in the source are reformatted, with no change in behaviour.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
