---
"@libredb/provider-redis": patch
---

On Node.js 26.15.1 and later, a TLS record the client cannot decrypt again fails the command in flight, or the connect, with the TLS error itself.
Node now destroys the socket after such an error, and the package failed the command as "Connection is closed." instead.
