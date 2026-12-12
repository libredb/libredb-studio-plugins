---
"@libredb/provider-postgres": patch
---

A connection string that names a certificate or key file with `sslrootcert`, `sslcert` or `sslkey` is refused by that parameter: set the CA, the client certificate and the client key in the connection's SSL / TLS settings instead.
The connection's user, password, host, port, database and TLS mode come only from the connection: a connection that states no user, or a connection string that names no host, is refused before anything is dialled; one that names no port dials 5432; one that names no database opens the database named after its user; one that states no TLS mode in its SSL / TLS settings or its connection string opens without TLS; and one that states no password is refused when the server asks for one, while a server that asks for none is signed in to. Each refusal says where the value is stated, in the User or Password field, or in the connection string, which is read on its own.
The startup options, replication, binary transfer, client encoding and TLS negotiation follow the environment Studio is started with (`PGOPTIONS`, `PGREPLICATION`, `PGBINARY`, `PGCLIENT_ENCODING`, `PGSSLNEGOTIATION`) where the connection does not state them, as the operator configures it.
From a connection string, only the connection parameters the driver reads from one are handed on; a pool or socket option written in the string, such as `max` or `stream`, leaves the pool and its socket as Studio sets them.
A connection string that states its own TLS with `sslmode`, `ssl` or `sslnegotiation` is refused where the connection's SSL / TLS settings choose a mode that encrypts; where they choose none, or `disable`, the string's TLS decides.
