# @libredb/provider-hbase

`@libredb/provider-hbase` is the LibreDB Studio provider for Apache HBase.
It has been run against HBase 2.5.16, 2.6.7 and 3.0.1, through their REST server.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/hbase.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/hbase/docs/hbase.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
