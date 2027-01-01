# @libredb/provider-graylog

`@libredb/provider-graylog` is the LibreDB Studio provider for Graylog.
It has been run against Graylog 6.0.14 and 7.2.3, straight and through a gateway with a path of its own.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/graylog.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/graylog/docs/graylog.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
