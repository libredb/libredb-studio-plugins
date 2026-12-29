# @libredb/provider-surrealdb

`@libredb/provider-surrealdb` is the LibreDB Studio provider for SurrealDB.
It runs SurrealQL over the server's own gRPC service, from SurrealDB 3.3 on.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/surrealdb.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/surrealdb/docs/surrealdb.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
SurrealDB is a trademark of SurrealDB Ltd; this package is not made or endorsed by SurrealDB.
It is released under the MIT licence.
