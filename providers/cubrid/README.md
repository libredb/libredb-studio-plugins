# @libredb/provider-cubrid

`@libredb/provider-cubrid` is the LibreDB Studio provider for CUBRID.
It speaks the broker's own protocol and needs no driver.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/cubrid.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/cubrid/docs/cubrid.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
