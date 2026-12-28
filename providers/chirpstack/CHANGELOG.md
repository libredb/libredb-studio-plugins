# @libredb/provider-chirpstack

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
