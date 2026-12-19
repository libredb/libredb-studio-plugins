---
"@libredb/provider-opcua": patch
---

The package now bundles node-opcua-client and node-opcua-transport 2.196.0, with node-opcua-certificate-manager 2.195.0.
A server that acknowledges a larger receive buffer than the client offered no longer makes the client accept chunks past the size it asked for.
