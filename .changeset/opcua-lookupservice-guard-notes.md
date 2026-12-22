---
"@libredb/provider-opcua": patch
---

The notes on the `dns.lookupService` guard name the throw it still catches: an empty host name, which `dns.lookup` answers with a `null` address on Node.js 24 and Bun 1.5.
A zone-indexed IPv6 address no longer throws on a supported runtime.
