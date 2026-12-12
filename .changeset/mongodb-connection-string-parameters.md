---
"@libredb/provider-mongodb": patch
---

A connection string that names a file with `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile`, in any letter case, is refused by that parameter: set the CA, the client certificate and the client key in the connection's SSL / TLS settings instead.
A pasted connection string that names a file with `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile` is refused in the same words, and the paste box is cleared.
A connection string that signs in with `MONGODB-AWS` or `GSSAPI`, or whose `authMechanismProperties` names `ENVIRONMENT` for `MONGODB-OIDC`, is refused before a client is made: Studio signs in to MongoDB only with the credentials the connection states, its user and password, or a client certificate set under SSL / TLS.
A connection string that turns off the check of the server's name with `tlsAllowInvalidHostnames=true` or `tlsInsecure=true` is refused where the connection's SSL / TLS settings choose `verify-system` or `verify-full`, which check it; a pasted string with `tlsAllowInvalidHostnames=true` reads as `verify-ca`.
