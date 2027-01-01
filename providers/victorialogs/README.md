# @libredb/provider-victorialogs

`@libredb/provider-victorialogs` is the LibreDB Studio provider for VictoriaLogs.
It has been run against VictoriaLogs 1.40.0 and 1.57.0, as a single server, as a cluster, and through a gateway that asks for a sign-in.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/victorialogs.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/victorialogs/docs/victorialogs.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
