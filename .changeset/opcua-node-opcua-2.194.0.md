---
"@libredb/provider-opcua": patch
---

The package now bundles node-opcua-client 2.194.0, with node-opcua-certificate-manager and node-opcua-transport 2.193.0.
An answer whose sequence header the library does not expect now fails its read at once, naming the broken connection, instead of waiting out the transaction timeout, and the next read is answered on a new channel.
