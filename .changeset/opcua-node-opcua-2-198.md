---
"@libredb/provider-opcua": patch
---

The package now bundles node-opcua-client 2.198.5, with node-opcua-certificate-manager 2.198.3, node-opcua-transport 2.198.4 and node-opcua-security-ecc 2.198.4.
The elliptic-curve security policies, which node-opcua moved into the last of these, still open when `securityPolicyUri` names one.
A server certificate, or the certificate of a CA above it, that carries a critical extension the library does not process, such as name constraints, is now refused even when it is trusted, as RFC 5280 asks.
The refusal says that Studio made it, and what to do.
Any other trust list and client certificate are used as they are.
