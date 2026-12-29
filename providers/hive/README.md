# @libredb/provider-hive

`@libredb/provider-hive` is the LibreDB Studio provider for Apache Hive and Apache Impala.
It also connects to Apache Kyuubi, as Apache Hive.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own documents are [docs/hive.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/hive/docs/hive.md) and [docs/impala.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/hive/docs/impala.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
