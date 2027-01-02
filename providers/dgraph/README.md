# @libredb/provider-dgraph

`@libredb/provider-dgraph` is the LibreDB Studio provider for Dgraph.
It runs queries in DQL and shows each node as a row, lists the types, predicates and edges of a store, and writes nothing.
It has been run against Dgraph 24.1.9 and 25.5.2.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/dgraph.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/dgraph/docs/dgraph.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
