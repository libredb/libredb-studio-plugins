---
"@libredb/provider-chirpstack": minor
---

Add the ChirpStack provider, which reads a ChirpStack v4 LoRaWAN Network Server over its gRPC API.
It browses tenants, applications, gateways, device profiles, devices and multicast groups, shows their settings and a profile's codec script, and runs JSON read requests for lists, metrics, a device's downlink queue and short windows of events and frames.
A device's row in the tree offers Read events and Read frames, and a gateway's Read frames.
It calls no method that writes and none that answers a device key.
