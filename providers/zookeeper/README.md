# @libredb/provider-zookeeper

`@libredb/provider-zookeeper` is the LibreDB Studio provider for Apache ZooKeeper.
It lists the nodes level by level, and reads and writes them with the commands of `zkCli.sh`.
It has been run against ZooKeeper 3.8.8, 3.9.7 and 3.10.0.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/zookeeper.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/zookeeper/docs/zookeeper.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
