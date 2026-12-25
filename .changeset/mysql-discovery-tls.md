---
"@libredb/provider-mysql": minor
---

Require TLS (`require`) on container-discovered MySQL and Percona connections; MariaDB and MySQL-compatible state no TLS mode and connect without TLS.
Under `require`, servers without TLS 1.2 are refused: MySQL 5.6 offers no TLS (`HANDSHAKE_NO_SSL_SUPPORT`), and MySQL community builds before 5.7.28 (measured on 5.7.27) offer only TLS 1.0 and 1.1 (`ERR_SSL_UNSUPPORTED_PROTOCOL`).
Measured on 5.7.28 and 5.7.44, MySQL 5.7.28 and later offer TLS 1.2 and sign in under `require`.
To connect to a refused server, add it by hand with New connection and SSL / TLS `disable`.
A host whose SDK is 0.11.0 or older refuses this manifest, which states `tls` on its discovery variants, so a host takes this release with SDK 0.12.0 beside it.
