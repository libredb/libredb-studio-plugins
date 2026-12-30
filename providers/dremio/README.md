# @libredb/provider-dremio

`@libredb/provider-dremio` is the LibreDB Studio provider for Dremio.
It has been run against Dremio 26.0.5, the community edition.
What it says about Dremio Enterprise, access tokens among it, was read in Dremio's documentation and not tried; Dremio Cloud is not supported.
It runs SQL over the REST API of the Dremio console and shows the spaces and sources with their folders, tables and views.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/dremio.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/dremio/docs/dremio.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
