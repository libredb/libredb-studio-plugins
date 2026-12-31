# @libredb/provider-pulsar

`@libredb/provider-pulsar` is the LibreDB Studio provider for Apache Pulsar.
It reads what the topics of a cluster store, and how far their subscriptions have come, over Pulsar's admin REST API.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/pulsar.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/pulsar/docs/pulsar.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
