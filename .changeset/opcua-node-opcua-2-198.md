---
"@libredb/provider-opcua": patch
---

The package now bundles node-opcua-client 2.198.5, with node-opcua-certificate-manager 2.198.3, node-opcua-transport 2.198.4 and node-opcua-security-ecc 2.198.4.
The elliptic-curve security policies, which node-opcua moved into the last of these, still open when `securityPolicyUri` names one.
An existing trust list and client certificate are used as they are.
