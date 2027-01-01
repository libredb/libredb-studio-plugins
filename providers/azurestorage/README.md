# @libredb/provider-azurestorage

`@libredb/provider-azurestorage` is the LibreDB Studio provider for Azure Storage.
It has been run against Azurite 3.38.0, Microsoft's emulator, and an account in Azure has not been measured yet.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/azurestorage.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/azurestorage/docs/azurestorage.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
