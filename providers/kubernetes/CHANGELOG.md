# @libredb/provider-kubernetes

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
