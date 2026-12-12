---
"@libredb/provider-oracle": patch
---

The package now bundles node-oracledb 26.1.0, with the same three transport fixes patched in.
A connect string that asks for token authentication (TOKEN_AUTH) is refused, since the driver would read the token from the machine Studio runs on, and one that asks for encryption-only TLS (USE_EZ_TLS) is refused beside an SSL / TLS mode that encrypts, since the driver would then check no certificate.
