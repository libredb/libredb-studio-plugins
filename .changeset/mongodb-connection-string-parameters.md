---
"@libredb/provider-mongodb": patch
---

A connection string that names a file with `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile`, in any letter case, is refused by that parameter: set the CA, the client certificate and the client key in the connection's SSL / TLS settings instead.
A pasted connection string that names a file with `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile` is refused in the same words, and the paste box is cleared.
