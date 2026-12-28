---
"@libredb/provider-thethingsstack": minor
---

LibreDB Studio reads The Things Stack, the LoRaWAN network server, with an API key.
The tree shows the applications, end devices and gateways the key reaches; a device opens as its registry entry, network state and uplink formatter, and a gateway as its registry entry and connection.
One JSON read request in the editor lists them, or reads one device, its last uplinks or one gateway.
The package only reads, whatever the key allows, and shows no root key, session key or gateway secret.
