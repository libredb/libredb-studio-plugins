# @libredb/provider-consul

`@libredb/provider-consul` is the LibreDB Studio provider for Consul.
It has been run against Consul 1.21.5, 2.0.4 and 2.1.1.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/consul.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/consul/docs/consul.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
