# @libredb/provider-chirpstack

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

- a80f566: An error text of ChirpStack is read in one pass, however many spaces it holds.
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

- 338e365: Add the ChirpStack provider, which reads a ChirpStack v4 LoRaWAN Network Server over its gRPC API.
  It browses tenants, applications, gateways, device profiles, devices and multicast groups, shows their settings and a profile's codec script, and runs JSON read requests for lists, metrics, a device's downlink queue and short windows of events and frames.
  A device's row in the tree offers Read events and Read frames, and a gateway's Read frames.
  It calls no method that writes and none that answers a device key.

### Patch Changes

- 1c1877a: The engine's grants name no statement language for agent mode, which is closed, so they say what the manifest requests.
- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0
