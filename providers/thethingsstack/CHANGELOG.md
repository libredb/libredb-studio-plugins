# @libredb/provider-thethingsstack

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
