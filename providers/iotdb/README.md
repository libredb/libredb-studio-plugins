# @libredb/provider-iotdb

`@libredb/provider-iotdb` is the LibreDB Studio provider for Apache IoTDB and Apache IoTDB (table model).
A server of the 2.x line keeps data in a tree model and in a table model, and each is a connection type of its own; a 1.3 server has the tree model alone.
It has been run against Apache IoTDB 1.3.7 and 2.0.12, the standalone images of the project.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own documents are [docs/iotdb.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/iotdb/docs/iotdb.md) and [docs/iotdbtable.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/iotdb/docs/iotdbtable.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
