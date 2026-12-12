---
"@libredb/provider-oracle": patch
---

A connect string that names a wallet directory, as Easy Connect's `wallet_location` or a descriptor's `MY_WALLET_DIRECTORY` or `WALLET_LOCATION`, in any spelling the driver reads, is refused: set the certificates in the connection's SSL / TLS settings instead. `SYSTEM`, which names the system's trust store, is accepted.
