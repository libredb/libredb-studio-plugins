# @libredb/provider-thethingsstack

## 0.1.11

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.10

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.9

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.8

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.7

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.6

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.5

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.4

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.3

### Patch Changes

- e428a40: The JSON of a source document is written by the SDK's `indentedJson`, and its text is unchanged.
- 37f509e: A source document is shown without indentation where indenting it would take more than 1,000,000 characters.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.2

### Patch Changes

- e3ec21e: A message of the server longer than 65,536 characters is not shown; a sentence that says so stands in its place.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.1.1

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.1.0

### Minor Changes

- 685e60d: LibreDB Studio reads The Things Stack, the LoRaWAN network server, with an API key.
  The tree shows the applications, end devices and gateways the key reaches; a device opens as its registry entry, network state and uplink formatter, and a gateway as its registry entry and connection.
  One JSON read request in the editor lists them, or reads one device, its last uplinks or one gateway.
  The package only reads, whatever the key allows, and shows no root key, session key or gateway secret.

### Patch Changes

- 1c1877a: The engine's grants name no statement language for agent mode, which is closed, so they say what the manifest requests.
- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0
