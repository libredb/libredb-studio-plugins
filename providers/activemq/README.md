# @libredb/provider-activemq

`@libredb/provider-activemq` is the LibreDB Studio provider for Apache Artemis and Apache ActiveMQ Classic.
It looks at queues and their messages over the management bridge of the broker's web console, and takes no message.
It has been run against Apache Artemis 2.44.0 and 2.58.0 and Apache ActiveMQ Classic 5.19.13 and 6.4.1.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own documents are [docs/activemq.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/activemq/docs/activemq.md) and [docs/artemis.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/activemq/docs/artemis.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
