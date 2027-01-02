# @libredb/provider-cratedb

`@libredb/provider-cratedb` is the LibreDB Studio provider for CrateDB.
It runs SQL over the HTTP interface, shows the schemas with their tables, views and foreign tables, and ends a cancelled statement on the server.
It has been run against CrateDB 5.10.16 and 6.5.4.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/cratedb.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/cratedb/docs/cratedb.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
