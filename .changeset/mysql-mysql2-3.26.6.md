---
"@libredb/provider-mysql": minor
---

The package now bundles mysql2 3.26.6, which no longer fetches the server's RSA public key over a connection without TLS, so a caching_sha2_password or sha256_password account whose hash the server has not cached is refused there, with a message asking for an SSL / TLS mode of require or stricter.
On a server that cannot prepare statements, a ? inside a double-quoted string or after a # comment is no longer read as a placeholder.
