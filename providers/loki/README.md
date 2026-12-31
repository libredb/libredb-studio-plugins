# @libredb/provider-loki

`@libredb/provider-loki` is the LibreDB Studio provider for Grafana Loki.
It has been run against Loki 3.0.0 and 3.7.11, straight and through a gateway that asks for a sign-in.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/loki.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/loki/docs/loki.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
