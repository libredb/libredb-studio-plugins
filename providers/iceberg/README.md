# @libredb/provider-iceberg

`@libredb/provider-iceberg` is the LibreDB Studio provider for Apache Iceberg.
It shows the metadata of an Iceberg REST catalog, and reads no rows.
It has been run against the reference server of Apache Iceberg 1.10.1, Apache Polaris 1.10.0, Lakekeeper 0.15.3, Project Nessie 0.110.2, Apache Gravitino 2.0.0, Unity Catalog 0.8.0 and the catalog of SeaweedFS 4.60.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/iceberg.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/iceberg/docs/iceberg.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
