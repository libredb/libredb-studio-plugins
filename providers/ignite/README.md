# @libredb/provider-ignite

`@libredb/provider-ignite` is the LibreDB Studio provider for Apache Ignite.
It connects to Apache Ignite 2 and has been run against 2.16.0 and 2.18.0, with each of the server's two SQL engines.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/ignite.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/ignite/docs/ignite.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
